//! The desktop's current display mode, which a first `game.prefs` profile
//! starts the game at (see [`crate::infra::mods::prepare_game_prefs`]).
//!
//! Only Windows is asked. Elsewhere the game runs under Wine, and
//! [`desktop_mode`] answers nothing.

/// Width and height in pixels, and the refresh rate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DisplayMode {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) refresh_hz: u32,
}

/// The mode the desktop is in now, or `None` when it cannot be told.
pub(crate) fn desktop_mode() -> Option<DisplayMode> {
    system::desktop_mode()
}

#[cfg(windows)]
mod system {
    use super::DisplayMode;

    /// `ENUM_CURRENT_SETTINGS` from `wingdi.h`: the mode in use, rather than
    /// one from the list of supported modes.
    const ENUM_CURRENT_SETTINGS: u32 = 0xFFFF_FFFF;

    /// `DEVMODEW` from `wingdi.h`, with only the fields used here named.
    #[repr(C)]
    struct DevMode {
        /// `dmDeviceName` to `dmDriverVersion`.
        _name_and_versions: [u16; 34],
        size: u16,
        /// `dmDriverExtra` to `dmBitsPerPel`.
        _before_resolution: [u16; 51],
        width: u32,
        height: u32,
        /// `dmDisplayFlags`.
        _flags: u32,
        refresh_hz: u32,
        /// `dmICMMethod` to `dmPanningHeight`.
        _rest: [u32; 8],
    }

    /// `dmSize`: how many bytes [`DevMode`] is, as `DEVMODEW` without driver
    /// extras is.
    const DEV_MODE_SIZE: u16 = 220;

    // One check per field, so a layout that drifts says which field moved.
    const _: () = {
        use std::mem::offset_of;
        assert!(
            size_of::<DevMode>() == DEV_MODE_SIZE as usize,
            "DevMode is not the size of DEVMODEW"
        );
        assert!(offset_of!(DevMode, size) == 68, "dmSize is not at byte 68");
        assert!(
            offset_of!(DevMode, width) == 172,
            "dmPelsWidth is not at byte 172"
        );
        assert!(
            offset_of!(DevMode, height) == 176,
            "dmPelsHeight is not at byte 176"
        );
        assert!(
            offset_of!(DevMode, refresh_hz) == 184,
            "dmDisplayFrequency is not at byte 184"
        );
    };

    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumDisplaySettingsW(
            device_name: *const u16,
            mode_number: u32,
            mode: *mut DevMode,
        ) -> i32;
    }

    pub(super) fn desktop_mode() -> Option<DisplayMode> {
        let mut mode = DevMode {
            _name_and_versions: [0; 34],
            size: DEV_MODE_SIZE,
            _before_resolution: [0; 51],
            width: 0,
            height: 0,
            _flags: 0,
            refresh_hz: 0,
            _rest: [0; 8],
        };
        // SAFETY: a null device name asks about the current display, and
        // `mode` is a `DEVMODEW` that says how large it is.
        let found =
            unsafe { EnumDisplaySettingsW(std::ptr::null(), ENUM_CURRENT_SETTINGS, &raw mut mode) };
        // A refresh rate of 0 or 1 stands for "the hardware's default", which
        // is no rate to write down, and zero dimensions are no mode at all.
        (found != 0 && mode.width > 0 && mode.height > 0 && mode.refresh_hz > 1).then_some(
            DisplayMode {
                width: mode.width,
                height: mode.height,
                refresh_hz: mode.refresh_hz,
            },
        )
    }
}

#[cfg(not(windows))]
mod system {
    pub(super) fn desktop_mode() -> Option<super::DisplayMode> {
        None
    }
}
