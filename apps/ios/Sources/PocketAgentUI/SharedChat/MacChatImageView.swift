import Foundation
import ImageIO
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Strictly Memory-Only Same-Origin Chat Image Cache (PA-439)

/// Strictly in-memory image cache for native macOS chat messages (Markdown reply images,
/// user-attached prompt images, and tool-result images).
///
/// Security & privacy invariants:
/// - **Memory-only**: zero disk cache (`URLSessionConfiguration.ephemeral`, `urlCache = nil`,
///   `httpShouldSetCookies = false`).
/// - **Immediate wipe**: `wipeAll()` cancels all in-flight fetches and purges every entry
///   immediately on App Lock, logout, server switch, origin edit, or server deletion.
/// - **Same-origin only**: enforces `OriginGuard` + `SameOriginRedirectDelegate` (with mTLS
///   support) and refuses cross-origin redirects or non-2xx responses.
/// - **Bounded size & off-main-thread decode**: caps download bytes at
///   `NativeChatImageLimits.maxImageBytes` (12 MiB), downsamples oversized bitmaps via
///   `ImageIO` off the main thread, and bounds cache memory to 40 entries / 64 MiB.
@MainActor
public final class MacChatImageCache {
    public static let shared = MacChatImageCache()

    struct CachedImage {
        let image: ChatPlatformImage
        let pixelSize: CGSize
        let quickLookData: Data
        let quickLookMimeType: String
        let estimatedBytes: Int
    }

    private struct SendableDecodedImage: @unchecked Sendable {
        let cgImage: CGImage
        let pixelSize: CGSize
        let quickLookData: Data
        let quickLookMimeType: String
    }

    private enum FetchOutcome: Sendable {
        case success(Data)
        case failed
    }

    private static let maxEntries = 40
    private static let maxTotalBytes = 64 * 1024 * 1024
    private nonisolated static let maxDecodedPixelDimension: CGFloat = 2560

    private var entries: [String: CachedImage] = [:]
    private var lruOrder: [String] = []
    private var totalEstimatedBytes: Int = 0
    private var inFlightTasks: [String: Task<CachedImage?, Never>] = [:]
    private var wipeGeneration: UInt64 = 0

    private init() {}

    /// Immediately cancels every in-flight image download/decode and clears all cached
    /// images from RAM (called on App Lock, logout, server switch, origin change, delete).
    public func wipeAll() {
        wipeGeneration &+= 1
        let tasks = Array(inFlightTasks.values)
        inFlightTasks.removeAll()
        for task in tasks {
            task.cancel()
        }
        entries.removeAll(keepingCapacity: false)
        lruOrder.removeAll(keepingCapacity: false)
        totalEstimatedBytes = 0
    }

    func cachedImage(forKey key: String) -> CachedImage? {
        guard let item = entries[key] else { return nil }
        touchLRU(key)
        return item
    }

    func loadServerImage(
        url: URL,
        mimeType: String,
        profile: ServerProfile,
        cookieProvider: SessionCookieProvider,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> CachedImage? {
        guard !isLockedProvider(),
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              originGuard.isSameOriginNavigation(url: url) else {
            return nil
        }

        let cacheKey = "srv:\(profile.id.uuidString):\(url.absoluteString)"
        if let existing = cachedImage(forKey: cacheKey) {
            return existing
        }
        if let existingTask = inFlightTasks[cacheKey] {
            return await existingTask.value
        }

        let capturedGen = wipeGeneration
        let task = Task<CachedImage?, Never> { @MainActor [weak self] in
            guard let self else { return nil }
            defer {
                if self.wipeGeneration == capturedGen {
                    self.inFlightTasks.removeValue(forKey: cacheKey)
                }
            }

            let cookieHeader = await cookieProvider.cookieHeader(for: url)
            guard !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider() else {
                return nil
            }

            let outcome = await Self.fetchSameOriginBytes(
                url: url,
                originGuard: originGuard,
                cookieHeader: cookieHeader,
                maxBytes: NativeChatImageLimits.maxImageBytes
            )
            guard !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider(),
                  case .success(let rawData) = outcome else {
                return nil
            }

            let decoded = await Task.detached(priority: .userInitiated) {
                Self.decodeOffMainThread(rawData: rawData, mimeType: mimeType)
            }.value
            guard !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider(),
                  let decoded else {
                return nil
            }

            let cached = Self.buildCachedImage(from: decoded)
            self.store(cached, forKey: cacheKey)
            return cached
        }

        inFlightTasks[cacheKey] = task
        return await task.value
    }

    func loadInlineBase64Image(
        _ inlineImage: NativeInlineImageData,
        cacheKey: String,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> CachedImage? {
        guard !isLockedProvider() else { return nil }

        let fullKey = "b64:\(cacheKey)"
        if let existing = cachedImage(forKey: fullKey) {
            return existing
        }
        if let existingTask = inFlightTasks[fullKey] {
            return await existingTask.value
        }

        let capturedGen = wipeGeneration
        let task = Task<CachedImage?, Never> { @MainActor [weak self] in
            guard let self else { return nil }
            defer {
                if self.wipeGeneration == capturedGen {
                    self.inFlightTasks.removeValue(forKey: fullKey)
                }
            }

            let decoded = await Task.detached(priority: .userInitiated) { () -> SendableDecodedImage? in
                guard let rawData = inlineImage.decodedData() else { return nil }
                return Self.decodeOffMainThread(rawData: rawData, mimeType: inlineImage.mediaType)
            }.value

            guard !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider(),
                  let decoded else {
                return nil
            }

            let cached = Self.buildCachedImage(from: decoded)
            self.store(cached, forKey: fullKey)
            return cached
        }

        inFlightTasks[fullKey] = task
        return await task.value
    }

    // MARK: - LRU Bookkeeping

    private func touchLRU(_ key: String) {
        if let idx = lruOrder.firstIndex(of: key) {
            lruOrder.remove(at: idx)
        }
        lruOrder.append(key)
    }

    private func store(_ item: CachedImage, forKey key: String) {
        if let prev = entries[key] {
            totalEstimatedBytes = max(0, totalEstimatedBytes - prev.estimatedBytes)
        }
        entries[key] = item
        totalEstimatedBytes += item.estimatedBytes
        touchLRU(key)

        while entries.count > Self.maxEntries || totalEstimatedBytes > Self.maxTotalBytes {
            guard let oldest = lruOrder.first else { break }
            lruOrder.removeFirst()
            if let evicted = entries.removeValue(forKey: oldest) {
                totalEstimatedBytes = max(0, totalEstimatedBytes - evicted.estimatedBytes)
            }
            if oldest == key { break }
        }
    }

    private static func buildCachedImage(from decoded: SendableDecodedImage) -> CachedImage {
        let image = ChatPlatformImageOps.makeImage(cgImage: decoded.cgImage, pixelSize: decoded.pixelSize)
        let bitmapBytes = decoded.cgImage.bytesPerRow * decoded.cgImage.height
        let estimatedBytes = max(1024, bitmapBytes + decoded.quickLookData.count)
        return CachedImage(
            image: image,
            pixelSize: decoded.pixelSize,
            quickLookData: decoded.quickLookData,
            quickLookMimeType: decoded.quickLookMimeType,
            estimatedBytes: estimatedBytes
        )
    }

    // MARK: - Off-Main-Thread Decoding & Safe PNG Rasterization for Quick Look

    private nonisolated static func decodeOffMainThread(
        rawData: Data,
        mimeType: String
    ) -> SendableDecodedImage? {
        guard !rawData.isEmpty, rawData.count <= NativeChatImageLimits.maxImageBytes else {
            return nil
        }

        if let source = CGImageSourceCreateWithData(rawData as CFData, nil) {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: Int(maxDecodedPixelDimension),
            ]
            let decodedCG = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
                ?? CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            if let cgImage = decodedCG, cgImage.width > 0, cgImage.height > 0 {
                let pixelSize = CGSize(width: cgImage.width, height: cgImage.height)
                if let normalizedMime = QuickLookMimeAllowlist.normalize(mimeType) {
                    return SendableDecodedImage(
                        cgImage: cgImage,
                        pixelSize: pixelSize,
                        quickLookData: rawData,
                        quickLookMimeType: normalizedMime
                    )
                }
                if let pngData = encodePNG(from: cgImage) {
                    return SendableDecodedImage(
                        cgImage: cgImage,
                        pixelSize: pixelSize,
                        quickLookData: pngData,
                        quickLookMimeType: "image/png"
                    )
                }
            }
        }

        // Fallback for formats ImageIO doesn't directly thumbnail.
        if let cgImage = ChatPlatformImageOps.fallbackDecodeCGImage(from: rawData) {
            let pixelSize = CGSize(width: cgImage.width, height: cgImage.height)
            if let normalizedMime = QuickLookMimeAllowlist.normalize(mimeType) {
                return SendableDecodedImage(
                    cgImage: cgImage,
                    pixelSize: pixelSize,
                    quickLookData: rawData,
                    quickLookMimeType: normalizedMime
                )
            }
            if let pngData = encodePNG(from: cgImage) {
                return SendableDecodedImage(
                    cgImage: cgImage,
                    pixelSize: pixelSize,
                    quickLookData: pngData,
                    quickLookMimeType: "image/png"
                )
            }
        }

        return nil
    }

    private nonisolated static func encodePNG(from cgImage: CGImage) -> Data? {
        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            mutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        let out = mutableData as Data
        return out.isEmpty || out.count > NativeChatImageLimits.maxImageBytes ? nil : out
    }

    // MARK: - Bounded Same-Origin Fetcher (`OriginGuard` + `SameOriginRedirectDelegate`)

    private nonisolated static func fetchSameOriginBytes(
        url: URL,
        originGuard: OriginGuard,
        cookieHeader: String?,
        maxBytes: Int
    ) async -> FetchOutcome {
        guard originGuard.isSameOriginNavigation(url: url) else {
            return .failed
        }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 20
        )
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        if let cookieHeader, !cookieHeader.isEmpty {
            request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCache = nil
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let fetcher = BoundedSameOriginImageFetcher(
            originGuard: originGuard,
            maxBytes: maxBytes
        )
        return await fetcher.fetch(request: request, configuration: cfg)
    }

    private final class BoundedSameOriginImageFetcher: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let originGuard: OriginGuard
        private let redirectDelegate: SameOriginRedirectDelegate
        private let maxBytes: Int
        private let lock = NSLock()
        private var buffer = Data()
        private var failed = false
        private var continuation: CheckedContinuation<FetchOutcome, Never>?
        private var session: URLSession?

        init(originGuard: OriginGuard, maxBytes: Int) {
            self.originGuard = originGuard
            self.redirectDelegate = SameOriginRedirectDelegate(originGuard: originGuard)
            self.maxBytes = maxBytes
            super.init()
        }

        func fetch(request: URLRequest, configuration: URLSessionConfiguration) async -> FetchOutcome {
            let urlSession = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            lock.withLock { self.session = urlSession }
            let task = urlSession.dataTask(with: request)
            return await withTaskCancellationHandler {
                await withCheckedContinuation { cont in
                    lock.withLock { self.continuation = cont }
                    task.resume()
                }
            } onCancel: {
                task.cancel()
            }
        }

        func urlSession(
            _ session: URLSession,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            redirectDelegate.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            redirectDelegate.urlSession(session, task: task, didReceive: challenge, completionHandler: completionHandler)
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            redirectDelegate.urlSession(
                session,
                task: task,
                willPerformHTTPRedirection: response,
                newRequest: request
            ) { [weak self] allowedRequest in
                if allowedRequest == nil {
                    self?.lock.withLock { self?.failed = true }
                    task.cancel()
                }
                completionHandler(allowedRequest)
            }
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse,
                  !redirectDelegate.didBlockCrossOriginRedirect,
                  (200...299).contains(http.statusCode),
                  let responseURL = http.url,
                  originGuard.isSameOriginNavigation(url: responseURL),
                  http.expectedContentLength <= Int64(maxBytes) else {
                lock.withLock { failed = true }
                completionHandler(.cancel)
                return
            }
            if http.expectedContentLength > 0 && http.expectedContentLength <= Int64(maxBytes) {
                lock.withLock { buffer.reserveCapacity(Int(http.expectedContentLength)) }
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let exceeded: Bool = lock.withLock {
                if buffer.count + data.count > maxBytes {
                    failed = true
                    buffer.removeAll(keepingCapacity: false)
                    return true
                }
                buffer.append(data)
                return false
            }
            if exceeded {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let snapshot: (CheckedContinuation<FetchOutcome, Never>?, Bool, Data, URLSession?) = lock.withLock {
                let cont = continuation
                continuation = nil
                let isFailed = failed || redirectDelegate.didBlockCrossOriginRedirect
                let data = buffer
                buffer.removeAll(keepingCapacity: false)
                let urlSession = self.session
                self.session = nil
                return (cont, isFailed, data, urlSession)
            }
            snapshot.3?.finishTasksAndInvalidate()
            guard let cont = snapshot.0 else { return }
            if snapshot.1 || error != nil || snapshot.2.isEmpty {
                cont.resume(returning: .failed)
            } else {
                cont.resume(returning: .success(snapshot.2))
            }
        }
    }
}

// MARK: - Inline Markdown Reply Image View (Same-Origin Server, Remote Link, Fallback)

/// Renders a Markdown image `![alt](href)` inside an assistant reply (PA-439):
/// - Same-origin server images load via `MacChatImageCache` (bounded, off-main-thread decode,
///   memory-only) and open in Quick Look when clicked.
/// - Remote `http(s)://` images are NEVER auto-loaded; renders a quiet clickable link instead.
/// - Missing, traversal-rejected, or unreadable images always display their filename rather
///   than an empty space.
struct MacChatServerImageView: View {
    let resolution: NativeMarkdownImageResolution
    let profile: ServerProfile
    let cookieProvider: SessionCookieProvider
    let isLocked: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.openURL) private var openURL

    @State private var loadedImage: MacChatImageCache.CachedImage?
    @State private var isLoading: Bool = false
    @State private var didFail: Bool = false
    @State private var isHovered: Bool = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        switch resolution {
        case .sameOriginServer(let url, let filename, let mimeType, let altText):
            serverImageBody(url: url, filename: filename, mimeType: mimeType, altText: altText)
                .task(id: "\(profile.id.uuidString):\(url.absoluteString):\(isLocked)") {
                    guard !isLocked else {
                        loadedImage = nil
                        isLoading = false
                        didFail = false
                        return
                    }
                    if let cached = MacChatImageCache.shared.cachedImage(
                        forKey: "srv:\(profile.id.uuidString):\(url.absoluteString)"
                    ) {
                        loadedImage = cached
                        isLoading = false
                        didFail = false
                        return
                    }
                    isLoading = true
                    didFail = false
                    let result = await MacChatImageCache.shared.loadServerImage(
                        url: url,
                        mimeType: mimeType,
                        profile: profile,
                        cookieProvider: cookieProvider,
                        isLockedProvider: { isLocked }
                    )
                    guard !Task.isCancelled else { return }
                    isLoading = false
                    loadedImage = result
                    didFail = (result == nil)
                }

        case .remoteLink(let url, let label):
            Button {
                guard !isLocked else { return }
                openURL(url)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "link")
                        .font(.caption)
                        .foregroundStyle(Color.accentColor)
                    Text(label)
                        .font(.callout)
                        .foregroundStyle(Color.accentColor)
                        .underline(isHovered)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text("(remote image)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .chatPlatformTouchTarget()
                .background(
                    Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.035),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(
                            ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.45),
                            lineWidth: isIncreaseContrast ? 1.0 : 0.75
                        )
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .onHover { hovering in isHovered = hovering }
            .help("Remote images are not loaded automatically. Click to open \(url.absoluteString) in your browser.")
            .accessibilityLabel("Open remote image \(label) in browser")

        case .unavailable(let name, let altText):
            missingImagePlaceholder(filename: name, altText: altText)
        }
    }

    @ViewBuilder
    private func serverImageBody(
        url: URL,
        filename: String,
        mimeType: String,
        altText: String
    ) -> some View {
        if let loaded = loadedImage {
            MacChatRenderedImageCard(
                image: loaded.image,
                filename: filename,
                altText: altText,
                maxHeight: 420,
                isLocked: isLocked,
                onOpenQuickLook: {
                    ChatPlatformQuickLook.presentInlineData(
                        data: loaded.quickLookData,
                        filename: filename,
                        mimeType: loaded.quickLookMimeType,
                        isLockedProvider: { isLocked }
                    )
                }
            )
        } else if isLoading && !didFail {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text(filename)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.035),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(ChatPlatformColors.separator.opacity(0.45), lineWidth: 0.75)
            )
            .accessibilityLabel("Loading image \(altText)")
        } else {
            missingImagePlaceholder(filename: filename, altText: altText)
        }
    }

    private func missingImagePlaceholder(filename: String, altText: String) -> some View {
        let displayName = filename.isEmpty ? (altText.isEmpty ? "Image" : altText) : filename
        return HStack(spacing: 6) {
            Image(systemName: "photo.badge.exclamationmark")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(displayName)
                .font(.callout)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.035),
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(
                    ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.45),
                    lineWidth: isIncreaseContrast ? 1.0 : 0.75
                )
        )
        .help("Image unavailable: \(displayName)")
        .accessibilityLabel("Unavailable image: \(altText.isEmpty ? displayName : altText)")
    }
}

// MARK: - Inline Base64 Image View (User Prompt Attachment & Tool Result Image)

/// Renders an inline base64 image from `user_prompt.image` or `tool_result.image`
/// decoded off the main thread, fitted to the transcript column, and clickable for Quick Look.
struct MacChatInlineBase64ImageView: View {
    let inlineImage: NativeInlineImageData
    let cacheKey: String
    let altText: String
    let filename: String
    let maxHeight: CGFloat
    let isLocked: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var loadedImage: MacChatImageCache.CachedImage?
    @State private var didFail: Bool = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        Group {
            if let loaded = loadedImage {
                MacChatRenderedImageCard(
                    image: loaded.image,
                    filename: filename,
                    altText: altText,
                    maxHeight: maxHeight,
                    isLocked: isLocked,
                    onOpenQuickLook: {
                        ChatPlatformQuickLook.presentInlineData(
                            data: loaded.quickLookData,
                            filename: filename,
                            mimeType: loaded.quickLookMimeType,
                            isLockedProvider: { isLocked }
                        )
                    }
                )
            } else if didFail {
                HStack(spacing: 6) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(filename)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.035),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(
                            ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.45),
                            lineWidth: isIncreaseContrast ? 1.0 : 0.75
                        )
                )
                .accessibilityLabel("Unavailable image: \(altText)")
            } else {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text(filename)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
            }
        }
        .task(id: "\(cacheKey):\(isLocked)") {
            guard !isLocked else {
                loadedImage = nil
                didFail = false
                return
            }
            if let cached = MacChatImageCache.shared.cachedImage(forKey: "b64:\(cacheKey)") {
                loadedImage = cached
                didFail = false
                return
            }
            didFail = false
            let result = await MacChatImageCache.shared.loadInlineBase64Image(
                inlineImage,
                cacheKey: cacheKey,
                isLockedProvider: { isLocked }
            )
            guard !Task.isCancelled else { return }
            loadedImage = result
            didFail = (result == nil)
        }
    }
}

// MARK: - Shared Click-to-Quick-Look Image Frame

private struct MacChatRenderedImageCard: View {
    let image: ChatPlatformImage
    let filename: String
    let altText: String
    let maxHeight: CGFloat
    let isLocked: Bool
    let onOpenQuickLook: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var isHovered = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        VStack(alignment: .leading, spacing: 4) {
            Button {
                guard !isLocked else { return }
                onOpenQuickLook()
            } label: {
                Image(chatPlatformImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: .infinity, maxHeight: maxHeight, alignment: .leading)
                    .clipShape(shape)
                    .overlay(
                        shape.stroke(
                            isHovered
                                ? Color.accentColor.opacity(0.65)
                                : ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.45),
                            lineWidth: isHovered || isIncreaseContrast ? 1.0 : 0.75
                        )
                    )
                    .contentShape(shape)
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .onHover { hovering in isHovered = hovering }
            .chatPlatformTouchContextMenu {
                if !isLocked {
                    Button("Open in Quick Look") {
                        onOpenQuickLook()
                    }
                }
            }
            .help("Click to open \(filename) in Quick Look")
            .accessibilityLabel(altText.isEmpty ? filename : altText)
            .accessibilityHint("Click to open in Quick Look")

            if !altText.isEmpty && altText != filename {
                Text(altText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
    }
}
