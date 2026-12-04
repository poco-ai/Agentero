const MAX_PNG_BYTES: usize = 16 * 1024 * 1024;
const CAPTURE_ERROR: &str = "Could not capture browser viewport";
const ENCODE_ERROR: &str = "Could not encode browser snapshot";
const SIZE_ERROR: &str = "Browser snapshot exceeds 16 MiB";

pub fn capture(
    view: &wry::WebView,
    done: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
) -> Result<(), String> {
    platform::capture(view, done)
}

fn png_bytes(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_PNG_BYTES {
        return Err(SIZE_ERROR.into());
    }
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(ENCODE_ERROR.into());
    }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use std::cell::RefCell;
    use wry::WebViewExtMacOS;

    pub fn capture(
        view: &wry::WebView,
        done: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
    ) -> Result<(), String> {
        MainThreadMarker::new().ok_or_else(|| CAPTURE_ERROR.to_owned())?;
        let webview = view.webview();
        let pending = RefCell::new(Some((done, webview.clone())));
        let callback = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let Some((done, _webview)) = pending.borrow_mut().take() else {
                return;
            };
            let result = (|| {
                if !error.is_null() {
                    return Err(CAPTURE_ERROR.into());
                }
                let image = unsafe { image.as_ref() }.ok_or_else(|| CAPTURE_ERROR.to_owned())?;
                let tiff = image
                    .TIFFRepresentation()
                    .ok_or_else(|| ENCODE_ERROR.to_owned())?;
                let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)
                    .ok_or_else(|| ENCODE_ERROR.to_owned())?;
                let png = unsafe {
                    bitmap.representationUsingType_properties(
                        NSBitmapImageFileType::PNG,
                        &NSDictionary::new(),
                    )
                }
                .ok_or_else(|| ENCODE_ERROR.to_owned())?;
                if png.len() > MAX_PNG_BYTES {
                    return Err(SIZE_ERROR.into());
                }
                png_bytes(png.to_vec())
            })();
            let _ = done.send(result);
        });
        unsafe {
            webview.takeSnapshotWithConfiguration_completionHandler(None, &callback);
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::{
        Foundation::HGLOBAL,
        System::Com::{
            IStream, StructuredStorage::CreateStreamOnHGlobal, STATFLAG_NONAME, STATSTG,
            STREAM_SEEK_SET,
        },
    };
    use wry::WebViewExtWindows;

    fn read_png(stream: &IStream) -> Result<Vec<u8>, String> {
        let mut stat = STATSTG::default();
        unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }.map_err(|_| ENCODE_ERROR.to_owned())?;
        if stat.cbSize > MAX_PNG_BYTES as u64 {
            return Err(SIZE_ERROR.into());
        }
        if stat.cbSize == 0 {
            return Err(ENCODE_ERROR.into());
        }
        unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }.map_err(|_| ENCODE_ERROR.to_owned())?;
        let mut bytes = vec![0; stat.cbSize as usize];
        let mut offset = 0;
        while offset < bytes.len() {
            let remaining = bytes.len() - offset;
            let mut read = 0;
            unsafe {
                stream.Read(
                    bytes[offset..].as_mut_ptr().cast(),
                    remaining as u32,
                    Some(&mut read),
                )
            }
            .ok()
            .map_err(|_| ENCODE_ERROR.to_owned())?;
            if read == 0 || read as usize > remaining {
                return Err(ENCODE_ERROR.into());
            }
            offset += read as usize;
        }
        png_bytes(bytes)
    }

    pub fn capture(
        view: &wry::WebView,
        done: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
    ) -> Result<(), String> {
        let webview = view.webview();
        let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }
            .map_err(|_| CAPTURE_ERROR.to_owned())?;
        let callback_stream = stream.clone();
        let callback_view = webview.clone();
        let callback = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            let _webview = callback_view;
            let result = status
                .map_err(|_| CAPTURE_ERROR.to_owned())
                .and_then(|()| read_png(&callback_stream));
            let _ = done.send(result);
            Ok(())
        }));
        unsafe {
            webview.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &callback,
            )
        }
        .map_err(|_| CAPTURE_ERROR.to_owned())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::io::{self, Write};
    use webkit2gtk::{gio, glib, SnapshotOptions, SnapshotRegion, WebViewExt};
    use wry::WebViewExtUnix;

    #[derive(Default)]
    struct PngBuffer {
        bytes: Vec<u8>,
        exceeded: bool,
    }

    impl Write for PngBuffer {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if bytes.len() > MAX_PNG_BYTES - self.bytes.len() {
                self.exceeded = true;
                return Err(io::Error::other(SIZE_ERROR));
            }
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    pub fn capture(
        view: &wry::WebView,
        done: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
    ) -> Result<(), String> {
        let context = glib::MainContext::ref_thread_default();
        let _guard = if context.is_owner() {
            None
        } else {
            Some(context.acquire().map_err(|_| CAPTURE_ERROR.to_owned())?)
        };
        let webview = view.webview();
        let callback_view = webview.clone();
        webview.snapshot(
            SnapshotRegion::Visible,
            SnapshotOptions::NONE,
            None::<&gio::Cancellable>,
            move |surface| {
                let _webview = callback_view;
                let result = surface
                    .map_err(|_| CAPTURE_ERROR.to_owned())
                    .and_then(|surface| {
                        let image = cairo::ImageSurface::try_from(surface)
                            .map_err(|_| ENCODE_ERROR.to_owned())?;
                        let mut output = PngBuffer::default();
                        image.write_to_png(&mut output).map_err(|_| {
                            if output.exceeded {
                                SIZE_ERROR.to_owned()
                            } else {
                                ENCODE_ERROR.to_owned()
                            }
                        })?;
                        png_bytes(output.bytes)
                    });
                let _ = done.send(result);
            },
        );
        Ok(())
    }
}
