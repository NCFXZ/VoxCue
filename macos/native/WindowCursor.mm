#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>
#include <cstring>

// The title bar belongs to AppKit. Observe the front window after native hover
// dispatch so its frame and Chromium can keep their original hit tests.
enum class TopRegion { left, middle, right };

static NSCursor *titleCursor(TopRegion region) {
    if (@available(macOS 15, *)) {
        static NSArray<NSCursor *> *cursors;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            cursors = @[
                [NSCursor frameResizeCursorFromPosition:NSCursorFrameResizePositionTopLeft inDirections:NSCursorFrameResizeDirectionsAll],
                [NSCursor frameResizeCursorFromPosition:NSCursorFrameResizePositionTop inDirections:NSCursorFrameResizeDirectionsAll],
                [NSCursor frameResizeCursorFromPosition:NSCursorFrameResizePositionTopRight inDirections:NSCursorFrameResizeDirectionsAll],
            ];
        });
        return cursors[(NSUInteger)region];
    }
    if (region == TopRegion::middle) return NSCursor.resizeUpDownCursor;
    static NSCursor *left, *right;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSImage *source = NSCursor.resizeLeftRightCursor.image;
        const CGFloat side = ceil(hypot(source.size.width, source.size.height));
        const NSPoint center = NSMakePoint(side / 2, side / 2);
        auto rotate = [&](CGFloat degrees) {
            NSImage *image = [NSImage imageWithSize:NSMakeSize(side, side) flipped:NO drawingHandler:^BOOL(NSRect) {
                NSAffineTransform *transform = [NSAffineTransform transform];
                [transform translateXBy:center.x yBy:center.y];
                [transform rotateByDegrees:degrees];
                [transform concat];
                [source drawAtPoint:NSMakePoint(-source.size.width / 2, -source.size.height / 2)
                           fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1];
                return YES;
            }];
            return [[NSCursor alloc] initWithImage:image hotSpot:center];
        };
        left = rotate(-45);
        right = rotate(45);
    });
    return region == TopRegion::left ? left : right;
}

@interface VoxCueTitleCursors : NSObject {
    __weak NSWindow *_window;
    CFRunLoopObserverRef _observer;
    NSCursor *_shown;
    NSPoint _lastPoint;
}
- (instancetype)initWithWindow:(NSWindow *)window;
@end

@implementation VoxCueTitleCursors
- (instancetype)initWithWindow:(NSWindow *)window {
    if ((self = [super init])) {
        _window = window;
        __weak VoxCueTitleCursors *weakSelf = self;
        _observer = CFRunLoopObserverCreateWithHandler(nullptr, kCFRunLoopBeforeWaiting, true, LONG_MAX,
            ^(CFRunLoopObserverRef, CFRunLoopActivity) { [weakSelf updateCursor]; });
        CFRunLoopAddObserver(CFRunLoopGetMain(), _observer, kCFRunLoopCommonModes);
    }
    return self;
}
- (void)dealloc {
    if (_observer) {
        CFRunLoopObserverInvalidate(_observer);
        CFRelease(_observer);
    }
}
- (void)updateCursor {
    NSWindow *window = _window;
    if (!NSApp.isActive || !window.isKeyWindow || !window.isVisible || window.inLiveResize || NSEvent.pressedMouseButtons) {
        _shown = nil;
        return;
    }
    if (!(window.styleMask & NSWindowStyleMaskResizable) || (window.styleMask & NSWindowStyleMaskFullScreen)) {
        if (_shown && NSCursor.currentCursor == _shown) [NSCursor.arrowCursor set];
        _shown = nil;
        return;
    }
    const NSPoint point = window.mouseLocationOutsideOfEventStream;
    const CGFloat width = NSWidth(window.frame), fromTop = NSHeight(window.frame) - point.y;
    NSCursor *cursor = nil;
    // The system resize hotspot straddles the frame. Leave the traffic lights,
    // normal title dragging, and overlying panels to their usual owners.
    if (point.x >= -3 && point.x < width + 3 && fromTop >= -3 && fromTop < 12) {
        const bool left = point.x < 12, right = point.x >= width - 12;
        if (left || right || fromTop < 4) {
            NSPoint screen = [window convertPointToScreen:point];
            NSInteger above = [NSWindow windowNumberAtPoint:screen belowWindowWithWindowNumber:0];
            // Transparent pixels at a rounded top corner also hit the window behind it.
            const bool outerEdge = fromTop <= 0 || left || right;
            const bool unobscuredEdge = outerEdge && (above == 0 || above ==
                [NSWindow windowNumberAtPoint:screen belowWindowWithWindowNumber:window.windowNumber]);
            if (above == window.windowNumber || unobscuredEdge)
                cursor = titleCursor(left ? TopRegion::left : right ? TopRegion::right : TopRegion::middle);
        }
    }
    if (cursor) {
        if (cursor != _shown || NSCursor.currentCursor != cursor || !NSEqualPoints(point, _lastPoint))
            [cursor set];
    } else if (_shown && NSCursor.currentCursor == _shown) {
        [NSCursor.arrowCursor set];
    }
    _shown = cursor;
    _lastPoint = point;
}
@end

static char titleCursorOwner;

static NSWindow *mainWindow(napi_env env, napi_callback_info info) {
    size_t argc = 1, length = 0;
    napi_value arg;
    void *bytes = nullptr, *address = nullptr;
    napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
    if (![NSThread isMainThread] || argc != 1 ||
        napi_get_buffer_info(env, arg, &bytes, &length) != napi_ok || length != sizeof(address)) {
        napi_throw_type_error(env, nullptr, "Expected a main-window view handle");
        return nil;
    }
    memcpy(&address, bytes, sizeof(address));
    NSView *view = (__bridge NSView *)address;
    NSWindow *window = view.window;
    NSView *frame = window.contentView.superview;
    if (!frame || ![NSApp.windows containsObject:window]) {
        napi_throw_error(env, nullptr, "Main window has no native frame");
        return nil;
    }
    return window;
}

static napi_value attach(napi_env env, napi_callback_info info) {
    NSWindow *window = mainWindow(env, info);
    if (!window) return nullptr;
    if (!objc_getAssociatedObject(window, &titleCursorOwner))
        objc_setAssociatedObject(window, &titleCursorOwner, [[VoxCueTitleCursors alloc] initWithWindow:window],
                                 OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static napi_value styleUpdateSaveSheet(napi_env env, napi_callback_info info) {
    NSWindow *window = mainWindow(env, info);
    if (!window) return nullptr;
    // Called synchronously after Electron disables this previously enabled window.
    // AppKit owns and removes this sheet when the save/install operation concludes.
    NSWindow *sheet = window.attachedSheet;
    if (!sheet || sheet.sheetParent != window) {
        napi_throw_error(env, nullptr, "Missing update save sheet");
        return nullptr;
    }
    sheet.alphaValue = 0.05;
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
    napi_value fn;
    napi_create_function(env, "attach", NAPI_AUTO_LENGTH, attach, nullptr, &fn);
    napi_set_named_property(env, exports, "attach", fn);
    napi_create_function(env, "styleUpdateSaveSheet", NAPI_AUTO_LENGTH, styleUpdateSaveSheet, nullptr, &fn);
    napi_set_named_property(env, exports, "styleUpdateSaveSheet", fn);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
