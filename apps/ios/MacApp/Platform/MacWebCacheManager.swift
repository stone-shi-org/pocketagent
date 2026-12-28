#if os(macOS)
import Combine
import Foundation
import PocketAgentCore
import WebKit

/// Blocks all HTTP redirects during static asset prefetch so an endpoint can never
/// redirect a cache-warming request cross-origin or to `/api/*`, and forwards mTLS
/// client-certificate challenges strictly for `originGuard`.
private final class MacNoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    let originGuard: OriginGuard

    init(originGuard: OriginGuard) {
        self.originGuard = originGuard
        super.init()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MTLSChallengeHandler.handleURLSessionChallenge(
            challenge,
            originGuard: originGuard,
            completionHandler: completionHandler
        )
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MTLSChallengeHandler.handleURLSessionChallenge(
            challenge,
            originGuard: originGuard,
            completionHandler: completionHandler
        )
    }
}

/// Manages PocketAgentMac's persistent shared `URLCache` (16 MiB memory / 100 MiB disk),
/// cookie-free background public-asset prefetching (`AssetPrefetcher`), and targeted or
/// full cache eviction (PA-417, mirroring iOS `WebCacheManager`).
@MainActor
public final class MacWebCacheManager: ObservableObject {
    public static let shared = MacWebCacheManager()

    @Published public private(set) var urlCacheHitCount: Int = 0
    @Published public private(set) var lastPrefetchStatus: AssetPrefetchRunStatus = .neverRun

    private static let indexDefaultsKey = "com.shifamily.pocketagent.macos.prefetchedAssetIndex.v1"
    private static let cacheDirectoryName = "PocketAgentMacURLCache"
    private static let webKitCacheDataTypes: Set<String> = [
        WKWebsiteDataTypeDiskCache,
        WKWebsiteDataTypeMemoryCache,
        WKWebsiteDataTypeFetchCache,
        WKWebsiteDataTypeOfflineWebApplicationCache,
    ]

    private let defaults: UserDefaults
    private var isConfigured = false
    private var index: PrefetchedAssetIndex
    private var activeTasksByOrigin: [String: Task<Void, Never>] = [:]

    private static func makePrefetchSession(originGuard: OriginGuard) -> URLSession {
        let config = URLSessionConfiguration.default
        config.urlCache = URLCache.shared
        config.requestCachePolicy = .returnCacheDataElseLoad
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.timeoutIntervalForRequest = AssetCacheConfig.requestTimeoutSeconds
        config.timeoutIntervalForResource = AssetCacheConfig.requestTimeoutSeconds * 2
        config.waitsForConnectivity = false
        let delegate = MacNoRedirectSessionDelegate(originGuard: originGuard)
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.indexDefaultsKey),
           let decoded = try? JSONDecoder().decode(PrefetchedAssetIndex.self, from: data) {
            self.index = decoded
        } else {
            self.index = PrefetchedAssetIndex()
        }
    }

    /// Configures `URLCache.shared` once at launch (16 MiB memory / 100 MiB disk)
    /// inside a `0700`, backup-excluded Caches subdirectory.
    public func configureSharedCache() {
        guard !isConfigured else { return }
        isConfigured = true

        let cacheDirectory = FileManager.default
            .urls(for: .cachesDirectory, in: .userDomainMask)
            .first?
            .appendingPathComponent(Self.cacheDirectoryName, isDirectory: true)

        if let cacheDirectory {
            try? MacFileProtection.createProtectedDirectory(at: cacheDirectory)
        }
        URLCache.shared = URLCache(
            memoryCapacity: AssetCacheConfig.memoryCapacityBytes,
            diskCapacity: AssetCacheConfig.diskCapacityBytes,
            directory: cacheDirectory
        )
    }

    /// Cancels any in-flight prefetch tasks (e.g. when App Lock engages).
    public func cancelAllPrefetches() {
        for task in activeTasksByOrigin.values {
            task.cancel()
        }
        activeTasksByOrigin.removeAll()
    }

    /// Extracts validated same-origin `/assets/*` and `/fonts/*` references from `html`
    /// and warms any uncached entries into `URLCache.shared` using a cookie-free session.
    public func warmAssets(fromHTML html: String, baseURL: URL, originGuard: OriginGuard) {
        configureSharedCache()

        let targets = AssetPrefetcher.extractAssetTargets(
            fromHTML: html,
            baseURL: baseURL,
            originGuard: originGuard
        )
        guard !targets.isEmpty else { return }

        let origin = originGuard.allowedOrigin
        let originKey = origin.serialized
        activeTasksByOrigin[originKey]?.cancel()
        lastPrefetchStatus = .running(targetCount: targets.count)

        let session = Self.makePrefetchSession(originGuard: originGuard)
        let task = Task { [weak self] in
            defer { session.finishTasksAndInvalidate() }
            var warmedURLs: [URL] = []
            var hitCount = 0
            var failedCount = 0
            for target in targets {
                if Task.isCancelled { return }
                guard let request = AssetPrefetcher.makePrefetchRequest(
                    for: target.url,
                    originGuard: originGuard
                ) else {
                    continue
                }

                if URLCache.shared.cachedResponse(for: request) != nil {
                    warmedURLs.append(target.url)
                    hitCount += 1
                    continue
                }

                do {
                    let (data, response) = try await session.data(for: request)
                    if Task.isCancelled { return }
                    guard let httpResponse = response as? HTTPURLResponse,
                          AssetPrefetcher.shouldCacheResponse(
                              httpResponse,
                              dataLength: data.count,
                              originGuard: originGuard
                          ) else {
                        URLCache.shared.removeCachedResponse(for: request)
                        failedCount += 1
                        continue
                    }

                    let cached = CachedURLResponse(
                        response: httpResponse,
                        data: data,
                        storagePolicy: .allowed
                    )
                    URLCache.shared.storeCachedResponse(cached, for: request)
                    warmedURLs.append(target.url)
                } catch {
                    failedCount += 1
                }
            }

            guard !Task.isCancelled, let self else { return }
            self.urlCacheHitCount += hitCount
            self.lastPrefetchStatus = .completed(
                warmedCount: warmedURLs.count,
                cacheHitCount: hitCount,
                failedCount: failedCount,
                finishedAt: Date()
            )
            if !warmedURLs.isEmpty {
                self.index.record(urls: warmedURLs, forOrigin: origin)
                self.persistIndex()
            }
        }

        activeTasksByOrigin[originKey] = task
    }

    /// Evicts cached static assets for a removed or origin-changed server profile
    /// without disturbing session cookies or caches belonging to remaining servers.
    public func evictCache(forOrigin origin: Origin?, remainingProfiles: [ServerProfile]) async {
        configureSharedCache()
        guard let origin else { return }

        let originKey = origin.serialized
        activeTasksByOrigin[originKey]?.cancel()
        activeTasksByOrigin.removeValue(forKey: originKey)

        let originStillInUse = remainingProfiles.contains { $0.origin == origin }
        if !originStillInUse {
            let trackedURLs = index.remove(forOrigin: origin)
            persistIndex()
            for url in trackedURLs {
                var req = URLRequest(url: url)
                req.httpShouldHandleCookies = false
                URLCache.shared.removeCachedResponse(for: req)
            }
        }

        if remainingProfiles.isEmpty {
            URLCache.shared.removeAllCachedResponses()
            index.removeAll()
            persistIndex()
        }

        let hostStillInUse = remainingProfiles.contains { $0.origin?.host == origin.host }
        if !hostStillInUse {
            await removeWebKitCacheRecords(matchingHost: origin.host)
        }
    }

    /// Evicts all cached static web assets (`URLCache.shared` + WebKit disk/memory/fetch
    /// caches) while preserving `HttpOnly` session cookies in `WKWebsiteDataStore.default()`.
    public func clearAllWebCache() async {
        configureSharedCache()
        cancelAllPrefetches()

        URLCache.shared.removeAllCachedResponses()
        index.removeAll()
        persistIndex()
        urlCacheHitCount = 0
        lastPrefetchStatus = .cleared(at: Date())

        await WKWebsiteDataStore.default().removeData(
            ofTypes: Self.webKitCacheDataTypes,
            modifiedSince: .distantPast
        )
    }

    /// Origin-checked JS snippet extracting only `<link[href]>` and `<script[src]>` tags
    /// from the already-loaded document without reading private DOM content.
    public static func makeAssetTagsSnapshotScript(allowedOrigin: Origin) -> String? {
        guard let originJSON = BridgeJSON.encodeForJavaScript(allowedOrigin.serialized) else {
            return nil
        }
        return """
        (function(){
          if (typeof window === 'undefined' || window !== window.top) return '';
          try {
            if (!window.location || window.location.origin !== \(originJSON)) return '';
          } catch (e) {
            return '';
          }
          if (typeof document === 'undefined' || !document) return '';
          var out = [];
          var links = document.querySelectorAll('link[href]');
          for (var i = 0; i < links.length && out.length < 64; i++) {
            out.push(links[i].outerHTML);
          }
          var scripts = document.querySelectorAll('script[src]');
          for (var j = 0; j < scripts.length && out.length < 96; j++) {
            out.push(scripts[j].outerHTML);
          }
          return out.join('\\n');
        })();
        """
    }

    private func removeWebKitCacheRecords(matchingHost host: String) async {
        let lowerHost = host.lowercased()
        let store = WKWebsiteDataStore.default()
        let records = await store.dataRecords(ofTypes: Self.webKitCacheDataTypes)
        let matching = records.filter { record in
            let display = record.displayName.lowercased()
            return display == lowerHost || lowerHost.hasSuffix("." + display)
        }
        guard !matching.isEmpty else { return }
        await store.removeData(ofTypes: Self.webKitCacheDataTypes, for: matching)
    }

    private func persistIndex() {
        if let encoded = try? JSONEncoder().encode(index) {
            defaults.set(encoded, forKey: Self.indexDefaultsKey)
        }
    }
}
#endif
