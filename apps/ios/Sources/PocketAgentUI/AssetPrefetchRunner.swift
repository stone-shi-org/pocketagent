#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import WebKit

/// Blocks all HTTP redirects during static asset prefetch so a misbehaving
/// endpoint can never redirect a cache-warming request cross-origin or to `/api/*`,
/// and handles mTLS client-certificate challenges strictly for `originGuard`.
private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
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

/// Manages PocketAgent's persistent shared `URLCache` (16 MiB memory / 100 MiB disk),
/// background public-asset prefetching, and targeted or full cache eviction (PA-346).
///
/// Design invariants:
/// - Never switches `WKWebView` onto a custom `WKURLSchemeHandler` URL; `HttpOnly`
///   cookies, WebAuthn, relative `/api/` & `/code/` routing, and `OriginGuard` stay intact.
/// - Prefetch requests run on a cookie-free `URLSession` (`httpShouldSetCookies = false`,
///   `httpCookieStorage = nil`, redirects refused) and only touch validated same-origin
///   `/assets/*` and `/fonts/*` paths.
@MainActor
public final class WebCacheManager: ObservableObject {
    public static let shared = WebCacheManager()

    @Published public private(set) var urlCacheHitCount: Int = 0
    @Published public private(set) var lastPrefetchStatus: AssetPrefetchRunStatus = .neverRun

    private static let indexDefaultsKey = "com.shifamily.pocketagent.prefetchedAssetIndex.v1"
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
        let delegate = NoRedirectSessionDelegate(originGuard: originGuard)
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

    /// Configures `URLCache.shared` once at app launch with generous memory/disk
    /// limits so immutable Vite JS/CSS bundles and Nerd Fonts survive relaunches.
    public func configureSharedCache() {
        guard !isConfigured else { return }
        isConfigured = true

        let cacheDirectory = FileManager.default
            .urls(for: .cachesDirectory, in: .userDomainMask)
            .first?
            .appendingPathComponent(AssetCacheConfig.diskCacheSubdirectory, isDirectory: true)

        if let cacheDirectory {
            try? FileManager.default.createDirectory(
                at: cacheDirectory,
                withIntermediateDirectories: true
            )
        }
        URLCache.shared = URLCache(
            memoryCapacity: AssetCacheConfig.memoryCapacityBytes,
            diskCapacity: AssetCacheConfig.diskCapacityBytes,
            directory: cacheDirectory
        )
    }

    /// Extracts `<script src="/assets/...">`, `<link rel="stylesheet" href="/assets/...">`,
    /// `<link rel="modulepreload" href="/assets/...">`, and `<link rel="preload" href="/fonts/...">`
    /// URLs from `html` and warms any uncached entries into `URLCache.shared`.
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

                // Skip network I/O when the immutable asset is already warm in URLCache.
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
                    // Best-effort prefetch; ignore transient offline/cancellation failures.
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

    /// Evicts cached static assets for a deleted server profile without disturbing
    /// session cookies or caches belonging to remaining saved servers.
    public func evictCache(for profile: ServerProfile, remainingProfiles: [ServerProfile]) async {
        configureSharedCache()

        guard let origin = profile.origin else { return }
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

        // Evict WebKit's static cache records for this host when no remaining profile uses it.
        let hostStillInUse = remainingProfiles.contains { $0.origin?.host == origin.host }
        if !hostStillInUse {
            await removeWebKitCacheRecords(matchingHost: origin.host)
        }
    }

    /// Evicts all cached static web assets (`URLCache.shared` + WebKit disk/memory/fetch
    /// caches) while preserving `HttpOnly` session cookies so the user stays signed in.
    public func clearAllWebCache() async {
        configureSharedCache()

        for task in activeTasksByOrigin.values {
            task.cancel()
        }
        activeTasksByOrigin.removeAll()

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

    /// Builds an origin-checked JS snippet that extracts only `<head>` asset tags
    /// (and any `<script src>` tags) from the already-loaded `index.html` document
    /// without re-fetching HTML or reading private DOM content.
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
