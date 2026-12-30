//! Exclude floating DOM controls from both drawing and hit testing. Coordinates
//! are logical window pixels, preserving the corners beyond the webview.
use super::SidebarBrowserOverlay;
#[cfg(not(target_os = "macos"))]
use super::ValidatedBounds;
use wry::WebView;

#[cfg(target_os = "macos")]
pub(super) use macos::Host;

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::{define_class, msg_send, rc::Retained, ClassType, DefinedClass, MainThreadOnly};
    use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
    use objc2_core_graphics::{CGMutablePath, CGPath};
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use objc2_quartz_core::{kCAFillRuleEvenOdd, CALayer, CAShapeLayer};
    use std::{cell::RefCell, ptr};
    use wry::WebViewExtMacOS;

    define_class!(
        #[unsafe(super(NSView))]
        #[ivars = RefCell<Option<Retained<CALayer>>>]
        struct AgenteroBrowserHost;

        impl AgenteroBrowserHost {
            #[unsafe(method_id(hitTest:))]
            fn hit_test(&self, point: NSPoint) -> Option<Retained<NSView>> {
                // SAFETY: AppKit is dispatching a hit test on the main thread.
                let parent = unsafe { self.superview() };
                let local = self.convertPoint_fromView(point, parent.as_deref());
                // Use the same rounded outline for pointer routing and the shadow.
                let path = self.ivars().borrow().as_ref().and_then(|layer| layer.shadowPath());
                if path.is_some_and(|path| unsafe { CGPath::contains_point(Some(&path), ptr::null(), local, false) }) {
                    None
                } else {
                    // The transparent host must never intercept the app outside its child.
                    let hit: Option<Retained<NSView>> = unsafe { msg_send![super(self), hitTest: point] };
                    hit.filter(|view| !ptr::eq(self.as_super(), &**view))
                }
            }
        }
    );

    pub(in super::super) struct Host(Retained<AgenteroBrowserHost>);

    impl Host {
        pub(in super::super) fn new(view: &WebView) -> Result<Self, String> {
            let web = view.webview();
            // SAFETY: Wry attached this child view to the live window on this thread.
            let parent = unsafe { web.superview() }.ok_or("Missing browser parent")?;
            // Match the existing parent's dimensions so Wry can keep positioning
            // the child using window coordinates, even while a mask is present.
            let host = AgenteroBrowserHost::alloc(web.mtm()).set_ivars(RefCell::default());
            let host: Retained<AgenteroBrowserHost> =
                unsafe { msg_send![super(host), initWithFrame: parent.bounds()] };
            host.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            host.setWantsLayer(true);
            parent.addSubview(&host);
            host.addSubview(&web);
            Ok(Self(host))
        }

        pub(in super::super) fn set(
            &self,
            view: &WebView,
            overlays: &[SidebarBrowserOverlay],
        ) -> Result<(), String> {
            let layer = self.0.layer().ok_or("No browser clipping layer")?;
            if let Some(old) = self.0.ivars().take() {
                old.removeFromSuperlayer();
            }
            if overlays.is_empty() {
                unsafe { layer.setMask(None) };
                return Ok(());
            }
            let frame = view.webview().frame();
            let outline = CGMutablePath::new();
            // Clip the native shadow to the page. The DOM draws the rest.
            let viewport = CGMutablePath::new();
            unsafe { CGMutablePath::add_rect(Some(&viewport), ptr::null(), frame) };
            let mut mask = CAShapeLayer::layer();
            mask.setFrame(layer.bounds());
            mask.setPath(Some(&viewport));
            for overlay in overlays {
                let r = overlay.bounds;
                let rect = NSRect::new(
                    NSPoint::new(r.x, layer.bounds().max().y - r.y - r.height),
                    NSSize::new(r.width, r.height),
                );
                // Intersect one mask per control. A single even-odd path would
                // paint the webview back where the close button overlaps a toast.
                let path = CGMutablePath::new();
                let cut = CAShapeLayer::layer();
                cut.setFrame(layer.bounds());
                // SAFETY: both paths are private and the new mask has no superlayer.
                unsafe {
                    CGMutablePath::add_rect(Some(&path), ptr::null(), layer.bounds());
                    for target in [&path, &outline] {
                        CGMutablePath::add_rounded_rect(
                            Some(target),
                            ptr::null(),
                            rect,
                            overlay.radius,
                            overlay.radius,
                        );
                    }
                    cut.setFillRule(kCAFillRuleEvenOdd);
                    cut.setMask(Some(&mask));
                }
                cut.setPath(Some(&path));
                mask = cut;
            }
            // The CSS shadow is underneath the native webview. Continue it
            // just inside the browser, without taking a snapshot of the page.
            let shadow = CALayer::layer();
            shadow.setFrame(layer.bounds());
            shadow.setZPosition(1.0);
            shadow.setShadowOpacity(0.17);
            shadow.setShadowOffset(NSSize::new(0.0, -3.0));
            shadow.setShadowRadius(7.0);
            shadow.setShadowPath(Some(&outline));
            layer.addSublayer(&shadow);
            self.0.ivars().replace(Some(shadow));
            unsafe { layer.setMask(Some(&mask)) };
            Ok(())
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.0.removeFromSuperview();
        }
    }
}

#[cfg(target_os = "windows")]
pub(super) fn set(
    view: &WebView,
    bounds: ValidatedBounds,
    overlays: &[SidebarBrowserOverlay],
) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::RECT,
        Graphics::Gdi::{
            CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF,
        },
        UI::WindowsAndMessaging::GetClientRect,
    };
    use wry::WebViewExtWindows;

    // Wry's child HWND is borderless. Derive the logical-to-client scale from
    // its current size so clipping follows the window across monitors.
    let hwnd = view.hwnd().0;
    // SAFETY: this live child belongs to the calling UI thread. SetWindowRgn
    // takes ownership of a region on success only.
    unsafe {
        if overlays.is_empty() {
            return (SetWindowRgn(hwnd, std::ptr::null_mut(), 1) != 0)
                .then_some(())
                .ok_or_else(|| "Could not clear browser clipping".into());
        }
        let mut client = RECT::default();
        if GetClientRect(hwnd, &mut client) == 0 || client.right <= 0 || client.bottom <= 0 {
            return Err("Missing browser client area".into());
        }
        let sx = f64::from(client.right) / bounds.width;
        let sy = f64::from(client.bottom) / bounds.height;
        let region = CreateRectRgn(0, 0, client.right, client.bottom);
        if region.is_null() {
            return Err("Could not create browser region".into());
        }
        for overlay in overlays {
            let r = overlay.bounds;
            let x = r.x - bounds.x;
            let y = r.y - bounds.y;
            let hole = CreateRoundRectRgn(
                (x * sx).floor() as i32,
                (y * sy).floor() as i32,
                ((x + r.width) * sx).ceil() as i32 + 1,
                ((y + r.height) * sy).ceil() as i32 + 1,
                (2.0 * overlay.radius * sx).round() as i32,
                (2.0 * overlay.radius * sy).round() as i32,
            );
            let ok = !hole.is_null() && CombineRgn(region, region, hole, RGN_DIFF) != 0;
            if !hole.is_null() {
                DeleteObject(hole);
            }
            if !ok {
                DeleteObject(region);
                return Err("Could not subtract browser overlay".into());
            }
        }
        if SetWindowRgn(hwnd, region, 1) == 0 {
            DeleteObject(region);
            return Err("Could not clip browser".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn set(
    view: &WebView,
    bounds: ValidatedBounds,
    overlays: &[SidebarBrowserOverlay],
) -> Result<(), String> {
    use cairo::{RectangleInt, Region};
    use gtk::prelude::*;
    use wry::WebViewExtUnix;

    let widget = view.webview();
    let display = widget.display();
    if !widget.has_window() || !display.supports_shapes() || !display.supports_input_shapes() {
        return Err("Window regions are unavailable on this display".into());
    }
    // GtkOverlay gives each overlay child a private window. Restrict that
    // window too, never the shared window behind the whole workspace.
    let slot = widget.parent_window().ok_or("Missing browser window")?;
    let parent = widget
        .parent()
        .and_then(|v| v.downcast::<gtk::Overlay>().ok())
        .and_then(|v| v.window())
        .ok_or("Missing browser overlay")?;
    if slot.parent().as_ref() != Some(&parent) || slot == parent {
        return Err("Browser has no private overlay window".into());
    }
    let region = if overlays.is_empty() {
        None
    } else {
        let region = Region::create_rectangle(&RectangleInt::new(
            0,
            0,
            bounds.width.round() as i32,
            bounds.height.round() as i32,
        ));
        for overlay in overlays {
            region
                .subtract(&overlay_region(bounds, overlay))
                .map_err(|e| e.to_string())?;
        }
        Some(region)
    };
    slot.shape_combine_region(region.as_ref(), 0, 0);
    widget.input_shape_combine_region(region.as_ref());
    Ok(())
}

// GTK uses an integer region for both painting and input. Round the two
// edges at pixel centers before intersecting with the page, so a control
// spanning the edge of the rail doesn't acquire two extra corners.
#[cfg(target_os = "linux")]
fn overlay_region(bounds: ValidatedBounds, overlay: &SidebarBrowserOverlay) -> cairo::Region {
    use cairo::{RectangleInt, Region};

    let rect = overlay.bounds;
    let x = (rect.x - bounds.x).round() as i32;
    let y = (rect.y - bounds.y).round() as i32;
    let width = rect.width.round() as i32;
    let height = rect.height.round() as i32;
    let radius = overlay.radius;
    let cap = (radius.round() as i32).min(height / 2);
    let mut rows = Vec::with_capacity((cap * 2 + 1) as usize);
    if height > cap * 2 {
        rows.push(RectangleInt::new(x, y + cap, width, height - cap * 2));
    }
    for row in 0..cap {
        let dy = radius - (f64::from(row) + 0.5);
        let inset = (radius - (radius * radius - dy * dy).sqrt()).round() as i32;
        for top in [y + row, y + height - 1 - row] {
            rows.push(RectangleInt::new(x + inset, top, width - 2 * inset, 1));
        }
    }
    Region::create_rectangles(&rows)
}
