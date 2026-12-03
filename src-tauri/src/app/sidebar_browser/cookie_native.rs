use super::cookie_file::ImportedCookie;

pub type Completion<T> = tokio::sync::oneshot::Sender<Result<T, String>>;

const CREATE_ERROR: &str = "Could not create native cookie";
const ATTRIBUTE_ERROR: &str = "Native cookie attributes could not be preserved";
const STORE_ERROR: &str = "Could not store cookie";
const READ_ERROR: &str = "Could not enumerate cookies";
const DELETE_ERROR: &str = "Could not delete cookies";

// The caller owns the operation lock and invokes these on the main thread,
// without a registry borrow. Never wait for a native callback on that thread.
pub fn set_cookie(
    view: &wry::WebView,
    cookie: ImportedCookie,
    done: Completion<()>,
) -> Result<(), String> {
    if cookie.domain.is_empty()
        || cookie.domain.starts_with('.')
        || [&cookie.name, &cookie.value, &cookie.domain, &cookie.path]
            .iter()
            .any(|value| value.contains('\0'))
    {
        return Err(CREATE_ERROR.into());
    }
    platform::set_cookie(view, cookie, done)
}

pub(super) enum Filter {
    All,
    Site(String),
    Domain(String),
}

impl Filter {
    pub(super) fn matches(&self, domain: &str) -> bool {
        match self {
            Self::All => true,
            Self::Site(host) => matches_host(domain, Some(host)),
            Self::Domain(exact) => domain.trim_start_matches('.').eq_ignore_ascii_case(exact),
        }
    }
}

pub fn read_cookies(
    view: &wry::WebView,
    done: Completion<Vec<ImportedCookie>>,
) -> Result<(), String> {
    platform::read_cookies(view, done)
}

pub fn clear_cookies(
    view: &wry::WebView,
    filter: Filter,
    done: Completion<usize>,
) -> Result<(), String> {
    platform::clear_cookies(view, filter, done)
}

fn native_domain(cookie: &ImportedCookie) -> String {
    if cookie.host_only {
        cookie.domain.clone()
    } else {
        format!(".{}", cookie.domain)
    }
}

fn matches_host(domain: &str, host: Option<&str>) -> bool {
    let Some(host) = host else {
        return true;
    };
    let domain = domain.to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    match domain.strip_prefix('.') {
        Some(domain) if !domain.is_empty() => {
            host == domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        }
        _ => host == domain,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::AnyObject};
    use objc2_foundation::{
        ns_string, NSArray, NSDate, NSDictionary, NSHTTPCookie, NSHTTPCookieDomain,
        NSHTTPCookieExpires, NSHTTPCookieName, NSHTTPCookiePath, NSHTTPCookieSecure,
        NSHTTPCookieValue, NSString,
    };
    use std::{
        cell::{Cell, RefCell},
        collections::HashSet,
        ptr::NonNull,
        rc::Rc,
    };
    use wry::WebViewExtMacOS;

    fn create_cookie(cookie: &ImportedCookie) -> Result<Retained<NSHTTPCookie>, String> {
        let domain = native_domain(cookie);
        let name = NSString::from_str(&cookie.name);
        let value = NSString::from_str(&cookie.value);
        let domain_string = NSString::from_str(&domain);
        let path = NSString::from_str(&cookie.path);
        let expires = cookie
            .expires
            .map(|seconds| NSDate::dateWithTimeIntervalSince1970(seconds as f64));
        // Foundation's strings are used here, as in Wry. In particular HttpOnly
        // has no exported property-key constant. Omit false flags entirely.
        let mut keys = unsafe {
            vec![
                NSHTTPCookieName,
                NSHTTPCookieValue,
                NSHTTPCookieDomain,
                NSHTTPCookiePath,
            ]
        };
        let mut values: Vec<&AnyObject> = vec![&name, &value, &domain_string, &path];
        if cookie.secure {
            keys.push(unsafe { NSHTTPCookieSecure });
            values.push(ns_string!("TRUE"));
        }
        if cookie.http_only {
            keys.push(ns_string!("HttpOnly"));
            values.push(ns_string!("TRUE"));
        }
        if let Some(expires) = &expires {
            keys.push(unsafe { NSHTTPCookieExpires });
            values.push(expires);
        }
        if let Some(policy) = cookie.same_site {
            keys.push(ns_string!("SameSite"));
            values.push(match policy {
                wry::cookie::SameSite::None => ns_string!("none"),
                wry::cookie::SameSite::Lax => ns_string!("lax"),
                wry::cookie::SameSite::Strict => ns_string!("strict"),
            });
        }
        let properties = NSDictionary::from_slices(&keys, &values);
        let native = unsafe { NSHTTPCookie::cookieWithProperties(&properties) }
            .ok_or_else(|| CREATE_ERROR.to_owned())?;
        let policy = native.sameSitePolicy().map(|policy| policy.to_string());
        // Foundation canonicalizes explicit None to nil (unrestricted). Do not
        // set any SameSite property at all when the imported field is absent.
        let policy_matches = match cookie.same_site {
            None => policy.is_none(),
            Some(wry::cookie::SameSite::None) => {
                policy.is_none() || policy.as_deref() == Some("none")
            }
            Some(wry::cookie::SameSite::Lax) => policy.as_deref() == Some("lax"),
            Some(wry::cookie::SameSite::Strict) => policy.as_deref() == Some("strict"),
        };
        if native.domain().to_string() != domain
            || native.isSecure() != cookie.secure
            || native.isHTTPOnly() != cookie.http_only
            || native.name().to_string() != cookie.name
            || native.value().to_string() != cookie.value
            || native.path().to_string() != cookie.path
            || !policy_matches
        {
            return Err(ATTRIBUTE_ERROR.into());
        }
        Ok(native)
    }

    pub fn read_cookies(
        view: &wry::WebView,
        done: Completion<Vec<ImportedCookie>>,
    ) -> Result<(), String> {
        let store = unsafe {
            view.webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
        };
        let done = RefCell::new(Some(done));
        unsafe {
            store.getAllCookies(&RcBlock::new(
                move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                    let Some(done) = done.borrow_mut().take() else {
                        return;
                    };
                    let result = cookies
                        .as_ref()
                        .to_vec()
                        .iter()
                        .map(|cookie| {
                            let domain = cookie.domain().to_string();
                            let same_site = match cookie
                                .sameSitePolicy()
                                .as_ref()
                                .map(|policy| policy.to_string())
                                .as_deref()
                            {
                                None => None,
                                Some("none") => Some(wry::cookie::SameSite::None),
                                Some("lax") => Some(wry::cookie::SameSite::Lax),
                                Some("strict") => Some(wry::cookie::SameSite::Strict),
                                _ => return Err(READ_ERROR.into()),
                            };
                            Ok(ImportedCookie {
                                name: cookie.name().to_string(),
                                value: cookie.value().to_string(),
                                domain: super::super::cookie_file::normalize_domain(&domain)
                                    .map_err(|_| READ_ERROR)?,
                                path: cookie.path().to_string(),
                                host_only: !domain.starts_with('.'),
                                secure: cookie.isSecure(),
                                http_only: cookie.isHTTPOnly(),
                                expires: cookie
                                    .expiresDate()
                                    .map(|date| date.timeIntervalSince1970() as i64),
                                same_site,
                            })
                        })
                        .collect();
                    let _ = done.send(result);
                },
            ));
        }
        Ok(())
    }

    fn identity(cookie: &NSHTTPCookie) -> (String, String, String) {
        (
            cookie.domain().to_string(),
            cookie.path().to_string(),
            cookie.name().to_string(),
        )
    }

    pub fn set_cookie(
        view: &wry::WebView,
        cookie: ImportedCookie,
        done: Completion<()>,
    ) -> Result<(), String> {
        let cookie = create_cookie(&cookie)?;
        let store = unsafe {
            view.webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
        };
        let callback_store = store.clone();
        let expected = cookie.clone();
        let done = RefCell::new(Some(done));
        unsafe {
            store.setCookie_completionHandler(
                &cookie,
                Some(&RcBlock::new(move || {
                    let Some(done) = done.borrow_mut().take() else {
                        return;
                    };
                    let done = RefCell::new(Some(done));
                    let expected = expected.clone();
                    // WKHTTPCookieStore's completion has no error argument.
                    // Verify the write asynchronously instead of assuming it succeeded.
                    callback_store.getAllCookies(&RcBlock::new(
                        move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                            let Some(done) = done.borrow_mut().take() else {
                                return;
                            };
                            let stored = cookies.as_ref().to_vec().into_iter().any(|cookie| {
                                identity(&cookie) == identity(&expected)
                                    && cookie.value() == expected.value()
                                    && cookie.isSecure() == expected.isSecure()
                                    && cookie.isHTTPOnly() == expected.isHTTPOnly()
                                    && cookie.sameSitePolicy() == expected.sameSitePolicy()
                            });
                            let _ = done.send(if stored {
                                Ok(())
                            } else {
                                Err(STORE_ERROR.into())
                            });
                        },
                    ));
                })),
            );
        }
        Ok(())
    }

    pub fn clear_cookies(
        view: &wry::WebView,
        filter: Filter,
        done: Completion<usize>,
    ) -> Result<(), String> {
        let store = unsafe {
            view.webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
        };
        let callback_store = store.clone();
        let done = RefCell::new(Some(done));
        unsafe {
            store.getAllCookies(&RcBlock::new(
                move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                    let Some(done) = done.borrow_mut().take() else {
                        return;
                    };
                    let cookies: Vec<_> = cookies
                        .as_ref()
                        .to_vec()
                        .into_iter()
                        .filter(|cookie| filter.matches(&cookie.domain().to_string()))
                        .collect();
                    let count = cookies.len();
                    if count == 0 {
                        let _ = done.send(Ok(0));
                        return;
                    }
                    let identities: Rc<HashSet<_>> =
                        Rc::new(cookies.iter().map(|cookie| identity(cookie)).collect());
                    let remaining = Rc::new(Cell::new(count));
                    let done = Rc::new(RefCell::new(Some(done)));
                    for cookie in cookies {
                        let remaining = remaining.clone();
                        let done = done.clone();
                        let identities = identities.clone();
                        let verify_store = callback_store.clone();
                        callback_store.deleteCookie_completionHandler(
                            &cookie,
                            Some(&RcBlock::new(move || {
                                remaining.set(remaining.get() - 1);
                                if remaining.get() != 0 {
                                    return;
                                }
                                let Some(done) = done.borrow_mut().take() else {
                                    return;
                                };
                                let done = RefCell::new(Some(done));
                                let identities = identities.clone();
                                // Deletion completions also have no error argument.
                                // Wait for every deletion, then check the original identities.
                                verify_store.getAllCookies(&RcBlock::new(
                                    move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                                        let Some(done) = done.borrow_mut().take() else {
                                            return;
                                        };
                                        let left =
                                            cookies.as_ref().to_vec().iter().any(|cookie| {
                                                identities.contains(&identity(cookie))
                                            });
                                        let _ = done.send(if left {
                                            Err(DELETE_ERROR.into())
                                        } else {
                                            Ok(count)
                                        });
                                    },
                                ));
                            })),
                        );
                    }
                },
            ));
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use webview2_com::{
        take_pwstr, GetCookiesCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Cookie, ICoreWebView2CookieManager, ICoreWebView2_2,
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX, COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
        },
    };
    use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
    use wry::WebViewExtWindows;

    fn manager(view: &wry::WebView) -> Result<ICoreWebView2CookieManager, String> {
        let webview = view
            .webview()
            .cast::<ICoreWebView2_2>()
            .map_err(|_| "Cookie manager is unavailable".to_owned())?;
        unsafe { webview.CookieManager() }.map_err(|_| "Cookie manager is unavailable".to_owned())
    }

    fn string(get: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> Result<String, String> {
        let mut pointer = PWSTR::null();
        let result = get(&mut pointer);
        let missing = pointer.is_null();
        let value = take_pwstr(pointer);
        result.map_err(|_| READ_ERROR)?;
        if missing {
            return Err(READ_ERROR.into());
        }
        Ok(value)
    }

    pub fn read_cookies(
        view: &wry::WebView,
        done: Completion<Vec<ImportedCookie>>,
    ) -> Result<(), String> {
        let manager = manager(view)?;
        unsafe {
            manager.GetCookies(
                PCWSTR::null(),
                &GetCookiesCompletedHandler::create(Box::new(move |status, cookies| {
                    let result = (|| {
                        status.map_err(|_| READ_ERROR)?;
                        let cookies = cookies.ok_or(READ_ERROR)?;
                        let mut count = 0;
                        cookies.Count(&mut count).map_err(|_| READ_ERROR)?;
                        let mut result = Vec::new();
                        for index in 0..count {
                            let cookie = cookies.GetValueAtIndex(index).map_err(|_| READ_ERROR)?;
                            let domain = domain(&cookie)?;
                            let mut secure = windows::core::BOOL::default();
                            let mut http_only = windows::core::BOOL::default();
                            let mut session = windows::core::BOOL::default();
                            let mut expiry = 0.0;
                            let mut policy = COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE;
                            cookie.IsSecure(&mut secure).map_err(|_| READ_ERROR)?;
                            cookie.IsHttpOnly(&mut http_only).map_err(|_| READ_ERROR)?;
                            cookie.IsSession(&mut session).map_err(|_| READ_ERROR)?;
                            cookie.Expires(&mut expiry).map_err(|_| READ_ERROR)?;
                            cookie.SameSite(&mut policy).map_err(|_| READ_ERROR)?;
                            let same_site = match policy {
                                COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE => {
                                    wry::cookie::SameSite::None
                                }
                                COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX => {
                                    wry::cookie::SameSite::Lax
                                }
                                COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT => {
                                    wry::cookie::SameSite::Strict
                                }
                                _ => return Err(READ_ERROR.to_owned()),
                            };
                            result.push(ImportedCookie {
                                name: string(|out| cookie.Name(out))?,
                                value: string(|out| cookie.Value(out))?,
                                domain: super::super::cookie_file::normalize_domain(&domain)
                                    .map_err(|_| READ_ERROR)?,
                                path: string(|out| cookie.Path(out))?,
                                host_only: !domain.starts_with('.'),
                                secure: secure.as_bool(),
                                http_only: http_only.as_bool(),
                                expires: (!session.as_bool()).then_some(expiry as i64),
                                same_site: Some(same_site),
                            });
                        }
                        Ok(result)
                    })();
                    let _ = done.send(result);
                    Ok(())
                })),
            )
        }
        .map_err(|_| READ_ERROR.to_owned())
    }

    fn domain(cookie: &ICoreWebView2Cookie) -> Result<String, String> {
        let mut pointer = PWSTR::null();
        let result = unsafe { cookie.Domain(&mut pointer) };
        let missing = pointer.is_null();
        // Free COM output even if the getter failed after allocating it.
        let domain = take_pwstr(pointer);
        result.map_err(|_| READ_ERROR.to_owned())?;
        if missing {
            return Err(READ_ERROR.into());
        }
        Ok(domain)
    }

    pub fn set_cookie(
        view: &wry::WebView,
        cookie: ImportedCookie,
        done: Completion<()>,
    ) -> Result<(), String> {
        let manager = manager(view)?;
        let native_domain = native_domain(&cookie);
        unsafe {
            let native = manager
                .CreateCookie(
                    &HSTRING::from(&cookie.name),
                    &HSTRING::from(&cookie.value),
                    &HSTRING::from(&native_domain),
                    &HSTRING::from(&cookie.path),
                )
                .map_err(|_| CREATE_ERROR.to_owned())?;
            native
                .SetIsSecure(cookie.secure)
                .map_err(|_| ATTRIBUTE_ERROR.to_owned())?;
            native
                .SetIsHttpOnly(cookie.http_only)
                .map_err(|_| ATTRIBUTE_ERROR.to_owned())?;
            if let Some(policy) = cookie.same_site {
                native
                    .SetSameSite(match policy {
                        wry::cookie::SameSite::None => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
                        wry::cookie::SameSite::Lax => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX,
                        wry::cookie::SameSite::Strict => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
                    })
                    .map_err(|_| ATTRIBUTE_ERROR.to_owned())?;
            }
            if let Some(expires) = cookie.expires {
                native
                    .SetExpires(expires as f64)
                    .map_err(|_| ATTRIBUTE_ERROR.to_owned())?;
            }
            if domain(&native)? != native_domain {
                return Err(ATTRIBUTE_ERROR.into());
            }
            // WebView2's mutation is synchronous; its HRESULT is completion.
            let result = manager
                .AddOrUpdateCookie(&native)
                .map_err(|_| STORE_ERROR.to_owned());
            let _ = done.send(result);
        }
        Ok(())
    }

    pub fn clear_cookies(
        view: &wry::WebView,
        filter: Filter,
        done: Completion<usize>,
    ) -> Result<(), String> {
        let manager = manager(view)?;
        let callback_manager = manager.clone();
        unsafe {
            manager.GetCookies(
                PCWSTR::null(),
                &GetCookiesCompletedHandler::create(Box::new(move |status, cookies| {
                    let result = (|| {
                        status.map_err(|_| READ_ERROR.to_owned())?;
                        let cookies = cookies.ok_or_else(|| READ_ERROR.to_owned())?;
                        let mut count = 0;
                        cookies
                            .Count(&mut count)
                            .map_err(|_| READ_ERROR.to_owned())?;
                        let mut targets = Vec::new();
                        for index in 0..count {
                            let cookie = cookies
                                .GetValueAtIndex(index)
                                .map_err(|_| READ_ERROR.to_owned())?;
                            if filter.matches(&domain(&cookie)?) {
                                targets.push(cookie);
                            }
                        }
                        let count = targets.len();
                        let mut failed = false;
                        for cookie in targets {
                            // Preserve the original COM object, including native domain scope.
                            if callback_manager.DeleteCookie(&cookie).is_err() {
                                failed = true;
                            }
                        }
                        if failed {
                            Err(DELETE_ERROR.into())
                        } else {
                            Ok(count)
                        }
                    })();
                    let _ = done.send(result);
                    Ok(())
                })),
            )
        }
        .map_err(|_| READ_ERROR.to_owned())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::{cell::RefCell, ptr, rc::Rc};
    use webkit2gtk::{
        gio, glib,
        glib::{thread_guard::ThreadGuard, translate::*},
        CookieManager, WebViewExt, WebsiteDataManagerExt,
    };
    use wry::WebViewExtUnix;

    fn manager(view: &wry::WebView) -> Result<CookieManager, String> {
        view.webview()
            .website_data_manager()
            .and_then(|manager| manager.cookie_manager())
            .ok_or_else(|| "Cookie manager is unavailable".to_owned())
    }

    pub fn set_cookie(
        view: &wry::WebView,
        cookie: ImportedCookie,
        done: Completion<()>,
    ) -> Result<(), String> {
        let manager = manager(view)?;
        let domain = native_domain(&cookie);
        // Unlike Cookie::new, this handles a null native constructor result.
        let pointer = unsafe {
            soup::ffi::soup_cookie_new(
                cookie.name.to_glib_none().0,
                cookie.value.to_glib_none().0,
                domain.to_glib_none().0,
                cookie.path.to_glib_none().0,
                -1,
            )
        };
        if pointer.is_null() {
            return Err(CREATE_ERROR.into());
        }
        let mut native: soup::Cookie = unsafe { from_glib_full(pointer) };
        native.set_secure(cookie.secure);
        native.set_http_only(cookie.http_only);
        if let Some(policy) = cookie.same_site {
            native.set_same_site_policy(match policy {
                wry::cookie::SameSite::None => soup::SameSitePolicy::None,
                wry::cookie::SameSite::Lax => soup::SameSitePolicy::Lax,
                wry::cookie::SameSite::Strict => soup::SameSitePolicy::Strict,
            });
        }
        if let Some(expires) = cookie.expires {
            let expires =
                glib::DateTime::from_unix_utc(expires).map_err(|_| ATTRIBUTE_ERROR.to_owned())?;
            native.set_expires(&expires);
        }
        if native.domain().as_deref() != Some(domain.as_str())
            || native.is_secure() != cookie.secure
            || native.is_http_only() != cookie.http_only
        {
            return Err(ATTRIBUTE_ERROR.into());
        }
        mutate_cookie(&manager, native, false, move |result| {
            let _ = done.send(result);
        })
    }

    pub fn read_cookies(
        view: &wry::WebView,
        done: Completion<Vec<ImportedCookie>>,
    ) -> Result<(), String> {
        all_cookies(&manager(view)?, move |cookies| {
            let result = cookies.and_then(|cookies| {
                cookies
                    .into_iter()
                    .map(|mut cookie| {
                        let domain = cookie.domain().ok_or(READ_ERROR)?.to_string();
                        let same_site = match cookie.same_site_policy() {
                            soup::SameSitePolicy::None => wry::cookie::SameSite::None,
                            soup::SameSitePolicy::Lax => wry::cookie::SameSite::Lax,
                            soup::SameSitePolicy::Strict => wry::cookie::SameSite::Strict,
                            _ => return Err(READ_ERROR.into()),
                        };
                        Ok(ImportedCookie {
                            name: cookie.name().ok_or(READ_ERROR)?.to_string(),
                            value: cookie.value().ok_or(READ_ERROR)?.to_string(),
                            domain: super::super::cookie_file::normalize_domain(&domain)
                                .map_err(|_| READ_ERROR)?,
                            path: cookie.path().ok_or(READ_ERROR)?.to_string(),
                            host_only: !domain.starts_with('.'),
                            secure: cookie.is_secure(),
                            http_only: cookie.is_http_only(),
                            expires: cookie.expires().map(|date| date.to_unix()),
                            same_site: Some(same_site),
                        })
                    })
                    .collect()
            });
            let _ = done.send(result);
        })
    }

    struct Deletes {
        remaining: usize,
        count: usize,
        failed: bool,
        done: Option<Completion<usize>>,
    }

    impl Deletes {
        fn complete(
            &mut self,
            succeeded: bool,
        ) -> Option<(Completion<usize>, Result<usize, String>)> {
            self.failed |= !succeeded;
            self.remaining -= 1;
            if self.remaining != 0 {
                return None;
            }
            self.done.take().map(|done| {
                (
                    done,
                    if self.failed {
                        Err(DELETE_ERROR.into())
                    } else {
                        Ok(self.count)
                    },
                )
            })
        }
    }

    pub fn clear_cookies(
        view: &wry::WebView,
        filter: Filter,
        done: Completion<usize>,
    ) -> Result<(), String> {
        let manager = manager(view)?;
        let callback_manager = manager.clone();
        all_cookies(&manager, move |cookies| {
            let result = cookies.and_then(|cookies| {
                let mut targets = Vec::new();
                for mut cookie in cookies {
                    if filter.matches(
                        cookie
                            .domain()
                            .as_deref()
                            .ok_or_else(|| READ_ERROR.to_owned())?,
                    ) {
                        targets.push(cookie);
                    }
                }
                Ok(targets)
            });
            let cookies = match result {
                Ok(cookies) => cookies,
                Err(error) => {
                    let _ = done.send(Err(error));
                    return;
                }
            };
            let count = cookies.len();
            if count == 0 {
                let _ = done.send(Ok(0));
                return;
            }
            let state = Rc::new(RefCell::new(Deletes {
                remaining: count,
                count,
                failed: false,
                done: Some(done),
            }));
            for cookie in cookies {
                let callback_state = state.clone();
                let launched = mutate_cookie(&callback_manager, cookie, true, move |result| {
                    let completion = callback_state.borrow_mut().complete(result.is_ok());
                    if let Some((done, result)) = completion {
                        let _ = done.send(result);
                    }
                });
                if launched.is_err() {
                    let completion = state.borrow_mut().complete(false);
                    if let Some((done, result)) = completion {
                        let _ = done.send(result);
                    }
                }
            }
        })
    }

    // WebKitGTK 2.0.2 omits this API from its Rust wrapper/ffi. These signatures
    // match Wry 0.57's private CookieManageExt, not a guessed substitute API.
    extern "C" {
        fn webkit_cookie_manager_get_all_cookies(
            manager: *mut webkit2gtk::ffi::WebKitCookieManager,
            cancellable: *mut gio::ffi::GCancellable,
            callback: gio::ffi::GAsyncReadyCallback,
            user_data: glib::ffi::gpointer,
        );
        fn webkit_cookie_manager_get_all_cookies_finish(
            manager: *mut webkit2gtk::ffi::WebKitCookieManager,
            result: *mut gio::ffi::GAsyncResult,
            error: *mut *mut glib::ffi::GError,
        ) -> *mut glib::ffi::GList;
    }

    fn all_cookies<F>(manager: &CookieManager, callback: F) -> Result<(), String>
    where
        F: FnOnce(Result<Vec<soup::Cookie>, String>) + 'static,
    {
        let context = glib::MainContext::ref_thread_default();
        let _guard = if context.is_owner() {
            None
        } else {
            Some(context.acquire().map_err(|_| READ_ERROR.to_owned())?)
        };
        unsafe extern "C" fn finish<F>(
            source: *mut glib::gobject_ffi::GObject,
            result: *mut gio::ffi::GAsyncResult,
            user_data: glib::ffi::gpointer,
        ) where
            F: FnOnce(Result<Vec<soup::Cookie>, String>) + 'static,
        {
            let callback: Box<ThreadGuard<F>> = unsafe { Box::from_raw(user_data.cast()) };
            let mut error = ptr::null_mut();
            let list = unsafe {
                webkit_cookie_manager_get_all_cookies_finish(source.cast(), result, &mut error)
            };
            let cookies: Vec<soup::Cookie> = unsafe { FromGlibPtrContainer::from_glib_full(list) };
            let result = if error.is_null() {
                Ok(cookies)
            } else {
                unsafe { glib::ffi::g_error_free(error) };
                Err(READ_ERROR.into())
            };
            callback.into_inner()(result);
        }
        let callback = Box::new(ThreadGuard::new(callback));
        unsafe {
            webkit_cookie_manager_get_all_cookies(
                manager.to_glib_none().0,
                ptr::null_mut(),
                Some(finish::<F>),
                Box::into_raw(callback).cast(),
            );
        }
        Ok(())
    }

    fn mutate_cookie<F>(
        manager: &CookieManager,
        mut cookie: soup::Cookie,
        delete: bool,
        callback: F,
    ) -> Result<(), String>
    where
        F: FnOnce(Result<(), String>) + 'static,
    {
        use webkit2gtk::CookieManagerExt;
        let message = if delete { DELETE_ERROR } else { STORE_ERROR };
        let callback = move |result: Result<(), glib::Error>| {
            callback(result.map_err(|_| message.to_owned()));
        };
        let cancellable: Option<&gio::Cancellable> = None;
        if delete {
            manager.delete_cookie(&mut cookie, cancellable, callback);
        } else {
            manager.add_cookie(&mut cookie, cancellable, callback);
        }
        Ok(())
    }
}
