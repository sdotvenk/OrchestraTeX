#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <stdbool.h>

// WebKit's host allowlist also stops connections that never become resource
// loads (for example preconnect). These settings are checked before use so
// an OS without them falls back to the static viewer.
@interface WKWebViewConfiguration (OXOfflinePreview)
@property (nonatomic, copy, setter=_setAllowedNetworkHosts:) NSSet<NSString *> *_allowedNetworkHosts;
@end

@interface WKPreferences (OXOfflinePreview)
- (void)_setPeerConnectionEnabled:(BOOL)enabled;
- (void)_setDNSPrefetchingEnabled:(BOOL)enabled;
- (void)_setAllowFileAccessFromFileURLs:(BOOL)enabled;
- (void)_setEnabled:(BOOL)enabled forFeature:(id)feature;
+ (NSArray *)_features;
@end

@protocol OXWebKitFeature
@property (nonatomic, readonly) NSString *key;
@end

typedef struct {
    const char *mime;
    const char *csp;
    const void *bytes;
    size_t len;
} OXArtifactResource;

extern bool ox_artifact_rust_navigation(const void *context, const char *url);
extern bool ox_artifact_rust_request(const void *context, const char *method,
                                    const char *url, OXArtifactResource *resource);
extern void ox_artifact_rust_ready(void *context, bool success);
extern void ox_artifact_rust_drop(void *context);

bool ox_artifact_available(void) {
    return [WKWebViewConfiguration instancesRespondToSelector:@selector(_setAllowedNetworkHosts:)]
        && [WKWebViewConfiguration instancesRespondToSelector:@selector(_allowedNetworkHosts)]
        && [WKPreferences instancesRespondToSelector:@selector(_setPeerConnectionEnabled:)]
        && [WKPreferences instancesRespondToSelector:@selector(_setDNSPrefetchingEnabled:)]
        && [WKPreferences instancesRespondToSelector:@selector(_setAllowFileAccessFromFileURLs:)]
        && [WKPreferences instancesRespondToSelector:@selector(_setEnabled:forFeature:)]
        && [WKPreferences respondsToSelector:@selector(_features)];
}

@interface OXArtifactWebView : WKWebView
@end

@implementation OXArtifactWebView
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender { return NSDragOperationNone; }
- (NSDragOperation)draggingUpdated:(id<NSDraggingInfo>)sender { return NSDragOperationNone; }
- (BOOL)prepareForDragOperation:(id<NSDraggingInfo>)sender { return NO; }
- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender { return NO; }
@end

@interface OXArtifactPreview : NSObject <NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKURLSchemeHandler>
@property (nonatomic) void *context;
@property (nonatomic, copy) NSString *label;
@property (nonatomic, strong) NSURL *entry;
@property (nonatomic, strong) NSWindow *window;
@end

// Constructed and accessed only on the main thread.
static NSMutableDictionary<NSString *, OXArtifactPreview *> *previews;

@implementation OXArtifactPreview
- (void)releaseContext {
    if (_context) {
        ox_artifact_rust_drop(_context);
        _context = NULL;
    }
}

- (void)dealloc {
    [self releaseContext];
}

- (void)revoke {
    WKWebView *webView = (WKWebView *)self.window.contentView;
    [webView stopLoading];
    webView.navigationDelegate = nil;
    webView.UIDelegate = nil;
    self.window.contentView = nil;
    self.window.delegate = nil;
    self.window = nil;
    [self releaseContext];
    [previews removeObjectForKey:self.label];
}

- (void)windowWillClose:(NSNotification *)notification {
    [self revoke];
}

- (void)openWithRules:(WKContentRuleList *)rules configuration:(WKWebViewConfiguration *)config {
    if (!_context) {
        return;
    }
    if (!rules || !ox_artifact_rust_navigation(_context, self.entry.absoluteString.UTF8String)) {
        ox_artifact_rust_ready(_context, false);
        [self revoke];
        return;
    }

    // This controller is fresh and has no user scripts or message handlers.
    // The view never goes through Tauri/Wry initialization or app protocols.
    config.userContentController = [[WKUserContentController alloc] init];
    [config.userContentController addContentRuleList:rules];
    [config setURLSchemeHandler:self forURLScheme:self.entry.scheme];
    NSRect frame = NSMakeRect(0, 0, 850, 700);
    WKWebView *webView = [[OXArtifactWebView alloc] initWithFrame:frame configuration:config];
    webView.navigationDelegate = self;
    webView.UIDelegate = self;
    webView.allowsLinkPreview = NO;
    // Runtime checks instead of @available: Rust links with -nodefaultlibs, so the
    // compiler-rt helper (__isPlatformVersionAtLeast) behind @available is missing.
    if ([webView respondsToSelector:@selector(setInspectable:)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
        webView.inspectable = NO;
#pragma clang diagnostic pop
    }
    [webView unregisterDraggedTypes];

    self.window = [[NSWindow alloc] initWithContentRect:frame
                                             styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                       NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
                                               backing:NSBackingStoreBuffered defer:NO];
    self.window.releasedWhenClosed = NO;
    self.window.tabbingMode = NSWindowTabbingModeDisallowed;
    self.window.delegate = self;
    self.window.title = @"HTML preview (scripts enabled)";
    self.window.contentView = webView;
    [self.window center];
    [webView loadRequest:[NSURLRequest requestWithURL:self.entry]];
    [self.window makeKeyAndOrderFront:nil];
    ox_artifact_rust_ready(_context, true);
}

- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)task {
    NSURLRequest *request = task.request;
    OXArtifactResource resource;
    if (!_context || !ox_artifact_rust_request(_context, request.HTTPMethod.UTF8String,
                                               request.URL.absoluteString.UTF8String, &resource)) {
        [task didFailWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorResourceUnavailable userInfo:nil]];
        return;
    }
    NSString *mime = [NSString stringWithUTF8String:resource.mime];
    NSDictionary *headers = @{
        @"Content-Type": mime,
        @"Content-Security-Policy": [NSString stringWithUTF8String:resource.csp],
        @"Cache-Control": @"no-store",
        @"Referrer-Policy": @"no-referrer",
        @"X-Content-Type-Options": @"nosniff",
        @"X-DNS-Prefetch-Control": @"off"
    };
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:request.URL
                                                              statusCode:200 HTTPVersion:@"HTTP/1.1"
                                                            headerFields:headers];
    NSData *bytes = [NSData dataWithBytes:resource.bytes length:resource.len];
    [task didReceiveResponse:response];
    [task didReceiveData:bytes];
    [task didFinish];
}

// Scheme tasks run to completion synchronously on the main thread.
- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)task {}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL allow = _context && action.targetFrame.isMainFrame
        && [action.request.HTTPMethod isEqualToString:@"GET"]
        && ox_artifact_rust_navigation(_context, action.request.URL.absoluteString.UTF8String);
    if ([action respondsToSelector:@selector(shouldPerformDownload)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
        allow = allow && !action.shouldPerformDownload;
#pragma clang diagnostic pop
    }
    decisionHandler(allow ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationResponse:(WKNavigationResponse *)response
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    BOOL allow = _context && response.isForMainFrame && response.canShowMIMEType
        && [response.response.MIMEType isEqualToString:@"text/html"]
        && ox_artifact_rust_navigation(_context, response.response.URL.absoluteString.UTF8String);
    decisionHandler(allow ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)config
  forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    return nil;
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completionHandler {
    completionHandler(nil);
}

// WebKit's default contextual actions can open links or hand downloads off to
// the OS. Suppress them for this view.
- (void)_webView:(WKWebView *)webView getContextMenuFromProposedMenu:(NSMenu *)menu
      forElement:(id)element userInfo:(id)userInfo completionHandler:(void (^)(NSMenu *))completionHandler {
    completionHandler(nil);
}
@end

void ox_artifact_open(void *context, const char *label, const char *entry, const char *rules) {
    OXArtifactPreview *preview = [[OXArtifactPreview alloc] init];
    preview.context = context;
    preview.label = [NSString stringWithUTF8String:label];
    preview.entry = [NSURL URLWithString:[NSString stringWithUTF8String:entry]];
    if (!ox_artifact_available()) {
        ox_artifact_rust_ready(context, false);
        return;
    }

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    config._allowedNetworkHosts = [NSSet set];
    if (!config._allowedNetworkHosts || config._allowedNetworkHosts.count != 0 ||
        config.websiteDataStore.isPersistent) {
        ox_artifact_rust_ready(context, false);
        return;
    }
    config.allowsAirPlayForMediaPlayback = NO;
    [config.preferences _setPeerConnectionEnabled:NO];
    [config.preferences _setDNSPrefetchingEnabled:NO];
    [config.preferences _setAllowFileAccessFromFileURLs:NO];
    for (id<OXWebKitFeature> feature in [WKPreferences _features]) {
        // WebTransport did not always honor the network-host allowlist.
        if ([feature.key hasPrefix:@"WebTransport"]) {
            [config.preferences _setEnabled:NO forFeature:feature];
        }
    }

    if (!previews) {
        previews = [[NSMutableDictionary alloc] init];
    }
    previews[preview.label] = preview;
    [[WKContentRuleListStore defaultStore]
        compileContentRuleListForIdentifier:@"com.orchestratex.artifact-offline-v1"
                      encodedContentRuleList:[NSString stringWithUTF8String:rules]
                           completionHandler:^(WKContentRuleList *list, NSError *error) {
        [preview openWithRules:list configuration:config];
    }];
}

void ox_artifact_close(const char *label) {
    OXArtifactPreview *preview = previews[[NSString stringWithUTF8String:label]];
    if (preview.window) {
        [preview.window close];
    } else {
        [preview revoke];
    }
}
