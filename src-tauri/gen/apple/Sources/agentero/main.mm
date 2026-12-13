#include "bindings/bindings.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// Tao 0.37 connects the first scene without delivering its URL contexts.
// Keep Tao's setup intact, then feed our launch links through its normal
// warm-open handler. Remove once connect_scene forwards these contexts.
static void installLaunchLinks() {
    Class delegate = NSClassFromString(@"TaoSceneDelegate");
    SEL connect = @selector(scene:willConnectToSession:options:);
    Method method = class_getInstanceMethod(delegate, connect);
    if (!method || ![delegate instancesRespondToSelector:@selector(scene:openURLContexts:)]) {
        return;
    }
    using Connect = void (*)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *);
    Connect original = reinterpret_cast<Connect>(method_getImplementation(method));
    IMP forward = imp_implementationWithBlock(^(id<UISceneDelegate> receiver, UIScene *scene,
                                               UISceneSession *session, UISceneConnectionOptions *options) {
        original(receiver, connect, scene, session, options);
        for (UIOpenURLContext *context in options.URLContexts) {
            NSURL *url = context.URL;
            if ([url.scheme isEqualToString:@"agentero"] &&
                ([url.host isEqualToString:@"pair"] || [url.host isEqualToString:@"collect"])) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [receiver scene:scene openURLContexts:[NSSet setWithObject:context]];
                });
                break;
            }
        }
    });
    class_replaceMethod(delegate, connect, forward, method_getTypeEncoding(method));
}

int main(int argc, char * argv[]) {
    [[NSNotificationCenter defaultCenter]
        addObserverForName:UIApplicationDidFinishLaunchingNotification
        object:nil queue:nil usingBlock:^(NSNotification *) { installLaunchLinks(); }];
    ffi::start_app();
    return 0;
}
