//! System ICU collation wrapper matching Node `localeCompare` ordering for
//! workspace directory and Git change listings.
//!
//! Loads `icu.dll` exclusively from `%SystemRoot%\System32` via
//! `LOAD_LIBRARY_SEARCH_SYSTEM32` and caches the resolved entry points for the
//! lifetime of the process. Each `Collator` instance owns its `UCollator`
//! handle and closes it on `Drop`.

#[cfg(windows)]
mod imp {
    use std::cmp::Ordering;
    use std::ffi::{c_char, c_void, CString};
    use std::ptr;
    use std::sync::OnceLock;
    use windows_sys::core::w;
    use windows_sys::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };

    type UCollator = c_void;
    type UErrorCode = i32;
    type UCollationResult = i32;

    type UcolOpenFn = unsafe extern "C" fn(*const c_char, *mut UErrorCode) -> *mut UCollator;
    type UcolCloseFn = unsafe extern "C" fn(*mut UCollator);
    type UcolStrcollUtf8Fn = unsafe extern "C" fn(
        *const UCollator,
        *const c_char,
        i32,
        *const c_char,
        i32,
        *mut UErrorCode,
    ) -> UCollationResult;

    struct IcuApi {
        open: UcolOpenFn,
        close: UcolCloseFn,
        strcoll_utf8: UcolStrcollUtf8Fn,
    }

    static ICU_API: OnceLock<Option<IcuApi>> = OnceLock::new();

    fn load_icu_api() -> Option<&'static IcuApi> {
        ICU_API
            .get_or_init(|| {
                // SAFETY: Loads only System32\icu.dll (kept loaded for the process)
                // and casts exported ICU4C C-ABI symbols to matching function signatures.
                unsafe {
                    let module = LoadLibraryExW(
                        w!("icu.dll"),
                        ptr::null_mut(),
                        LOAD_LIBRARY_SEARCH_SYSTEM32,
                    );
                    if module.is_null() {
                        return None;
                    }
                    let open = GetProcAddress(module, b"ucol_open\0".as_ptr())?;
                    let close = GetProcAddress(module, b"ucol_close\0".as_ptr())?;
                    let strcoll_utf8 = GetProcAddress(module, b"ucol_strcollUTF8\0".as_ptr())?;
                    Some(IcuApi {
                        open: std::mem::transmute(open),
                        close: std::mem::transmute(close),
                        strcoll_utf8: std::mem::transmute(strcoll_utf8),
                    })
                }
            })
            .as_ref()
    }

    pub(crate) struct Collator {
        api: &'static IcuApi,
        raw: *mut UCollator,
    }

    impl Collator {
        pub(crate) fn open(locale: &str) -> Result<Self, ()> {
            let api = load_icu_api().ok_or(())?;
            let c_locale = CString::new(locale).map_err(|_| ())?;
            let mut status: UErrorCode = 0;
            // SAFETY: `c_locale` is NUL-terminated for the call, and `status` is valid for writes.
            let raw = unsafe { (api.open)(c_locale.as_ptr(), &mut status) };
            // ICU treats status <= 0 as success (negative values are fallback warnings).
            if status > 0 || raw.is_null() {
                if !raw.is_null() {
                    // SAFETY: `raw` is a non-null handle returned by `ucol_open` and closed once.
                    unsafe { (api.close)(raw) };
                }
                return Err(());
            }
            Ok(Self { api, raw })
        }

        pub(crate) fn compare(&self, a: &str, b: &str) -> Ordering {
            if a.len() > i32::MAX as usize || b.len() > i32::MAX as usize {
                return a.cmp(b);
            }
            let mut status: UErrorCode = 0;
            // SAFETY: `self.raw` is live until `Drop`, lengths fit `i32`, and UTF-8 buffers stay valid for the call.
            let result = unsafe {
                (self.api.strcoll_utf8)(
                    self.raw,
                    a.as_ptr().cast(),
                    a.len() as i32,
                    b.as_ptr().cast(),
                    b.len() as i32,
                    &mut status,
                )
            };
            if status > 0 {
                return a.cmp(b);
            }
            result.cmp(&0)
        }
    }

    impl Drop for Collator {
        fn drop(&mut self) {
            // SAFETY: `Collator` uniquely owns `self.raw` and closes it exactly once on drop.
            unsafe { (self.api.close)(self.raw) };
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::cmp::Ordering;

    pub(crate) struct Collator;

    impl Collator {
        pub(crate) fn open(_locale: &str) -> Result<Self, ()> {
            Err(())
        }

        pub(crate) fn compare(&self, a: &str, b: &str) -> Ordering {
            a.cmp(b)
        }
    }
}

pub(crate) use imp::Collator;
