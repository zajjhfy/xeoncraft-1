use super::{palette_for, render_icon};
use ico::{IconDir, IconDirEntry, IconImage, ResourceType};
use protocol::native::{AppIconPreference, AppIconShortcutRefresh};
use std::{
    error::Error,
    ffi::OsString,
    fs, io,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
};
use walkdir::WalkDir;
use windows::{
    Win32::{
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
            CoTaskMemFree, CoUninitialize, IPersistFile, STGM_READ,
        },
        UI::Shell::{
            FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_PublicDesktop,
            FOLDERID_UserPinned, IShellLinkW, KF_FLAG_DEFAULT, SHCNE_ID, SHCNE_UPDATEDIR,
            SHCNE_UPDATEITEM, SHCNF_PATHW, SHChangeNotify, SHGetKnownFolderPath, ShellLink,
        },
    },
    core::{GUID, Interface, PCWSTR},
};

const ICON_SIZES: [u32; 6] = [16, 24, 32, 48, 64, 256];

struct ComApartment;

impl ComApartment {
    fn enter() -> windows::core::Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        Ok(Self)
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn known_folder(id: &GUID) -> Option<PathBuf> {
    let path = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) }.ok()?;
    let folder = unsafe { OsString::from_wide(path.as_wide()) };
    unsafe { CoTaskMemFree(Some(path.0.cast())) };
    Some(PathBuf::from(folder))
}

fn write_icon(preference: &AppIconPreference, directory: &Path) -> io::Result<PathBuf> {
    let palette = palette_for(preference);
    let hex = |[r, g, b]: [u8; 3]| format!("{r:02x}{g:02x}{b:02x}");
    let border = palette.border.map(hex).unwrap_or_else(|| "none".into());
    // Explorer can cache an icon by path, so different colors get different files.
    let path = directory.join(format!(
        "{}-{}-{border}.ico",
        hex(palette.bg),
        hex(palette.fg)
    ));
    fs::create_dir_all(directory)?;
    let mut icon = IconDir::new(ResourceType::Icon);
    for size in ICON_SIZES {
        let rgba = render_icon(preference, size).rgba().to_vec();
        icon.add_entry(IconDirEntry::encode(&IconImage::from_rgba_data(
            size, size, rgba,
        ))?);
    }
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    icon.write(temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    temporary.persist(&path).map_err(|error| error.error)?;
    Ok(path)
}

fn read_link(path: &Path) -> windows::core::Result<(IShellLinkW, IPersistFile)> {
    let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)? };
    let file: IPersistFile = link.cast()?;
    unsafe { file.Load(PCWSTR(wide_path(path).as_ptr()), STGM_READ)? };
    Ok((link, file))
}

fn path_from_buffer(buffer: &[u16]) -> PathBuf {
    let length = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    PathBuf::from(OsString::from_wide(&buffer[..length]))
}

fn update_link(path: &Path, executable: &Path, icon_path: &Path) -> windows::core::Result<bool> {
    let Ok((link, file)) = read_link(path) else {
        return Ok(false);
    };
    let mut target = [0; 32_768];
    if unsafe { link.GetPath(&mut target, std::ptr::null_mut(), 0) }.is_err() {
        return Ok(false);
    }
    let target = path_from_buffer(&target);
    let matches_executable = target.is_absolute()
        && target
            .file_name()
            .zip(executable.file_name())
            .is_some_and(|(target, exe)| target.eq_ignore_ascii_case(exe))
        && target.canonicalize().is_ok_and(|target| {
            target
                .as_os_str()
                .eq_ignore_ascii_case(executable.as_os_str())
        });
    if !matches_executable {
        return Ok(false);
    }
    unsafe {
        link.SetIconLocation(PCWSTR(wide_path(icon_path).as_ptr()), 0)?;
        file.Save(PCWSTR(wide_path(path).as_ptr()), true)?;
    }
    Ok(true)
}

fn notify_shell(path: &Path, event: SHCNE_ID) {
    let path = wide_path(path);
    unsafe { SHChangeNotify(event, SHCNF_PATHW, Some(path.as_ptr().cast()), None) };
}

pub(super) fn refresh(
    preference: &AppIconPreference,
    icon_directory: &Path,
) -> Result<AppIconShortcutRefresh, Box<dyn Error>> {
    let _apartment = ComApartment::enter()?;
    let executable = std::env::current_exe()?.canonicalize()?;
    let icon_path = write_icon(preference, icon_directory)?;
    notify_shell(&icon_path, SHCNE_UPDATEITEM);
    let roots = [
        (known_folder(&FOLDERID_Desktop), 1, false),
        (known_folder(&FOLDERID_PublicDesktop), 1, false),
        (known_folder(&FOLDERID_Programs), usize::MAX, false),
        (known_folder(&FOLDERID_CommonPrograms), usize::MAX, false),
        (
            known_folder(&FOLDERID_UserPinned).map(|path| path.join("TaskBar")),
            1,
            true,
        ),
    ];
    let mut result = AppIconShortcutRefresh::default();
    for (root, depth, is_taskbar) in roots {
        let Some(root) = root else { continue };
        for entry in WalkDir::new(&root)
            .min_depth(1)
            .max_depth(depth)
            .into_iter()
            .filter_map(Result::ok)
        {
            let path = entry.path();
            if !entry.file_type().is_file()
                || !path
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("lnk"))
            {
                continue;
            }
            match update_link(path, &executable, &icon_path) {
                Ok(true) => {
                    result.updated += 1;
                    result.taskbar_updated |= is_taskbar;
                    notify_shell(path, SHCNE_UPDATEITEM);
                }
                Ok(false) => {}
                Err(_) => result.failed += 1,
            }
        }
        if is_taskbar && result.taskbar_updated {
            notify_shell(&root, SHCNE_UPDATEDIR);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_changes_only_the_icon_of_a_matching_link() {
        let _apartment = ComApartment::enter().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let exe = temp.path().join("xeoncraft-desktop.exe");
        fs::write(&exe, []).unwrap();
        let other_install = temp.path().join("other-install");
        fs::create_dir(&other_install).unwrap();
        let other_exe = other_install.join("xeoncraft-desktop.exe");
        fs::write(&other_exe, []).unwrap();
        let shortcut = temp.path().join("Renamed shortcut.lnk");
        let icon = write_icon(&AppIconPreference::default(), temp.path()).unwrap();
        let entries = IconDir::read(fs::File::open(&icon).unwrap()).unwrap();
        assert_eq!(entries.entries().len(), ICON_SIZES.len());
        let link: IShellLinkW =
            unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }.unwrap();
        let persist: IPersistFile = link.cast().unwrap();
        unsafe {
            link.SetPath(PCWSTR(wide_path(&exe).as_ptr())).unwrap();
            link.SetArguments(windows::core::w!("--example")).unwrap();
            persist
                .Save(PCWSTR(wide_path(&shortcut).as_ptr()), true)
                .unwrap();
        }
        let before = fs::read(&shortcut).unwrap();
        assert!(!update_link(&shortcut, &other_exe.canonicalize().unwrap(), &icon).unwrap());
        assert_eq!(fs::read(&shortcut).unwrap(), before);
        assert!(update_link(&shortcut, &exe.canonicalize().unwrap(), &icon).unwrap());

        let (updated, _) = read_link(&shortcut).unwrap();
        let mut icon_buffer = [0; 1024];
        let mut icon_index = -1;
        let mut arguments = [0; 1024];
        unsafe {
            updated
                .GetIconLocation(&mut icon_buffer, &mut icon_index)
                .unwrap();
            updated.GetArguments(&mut arguments).unwrap();
        }
        assert_eq!(path_from_buffer(&icon_buffer), icon);
        assert_eq!(icon_index, 0);
        assert_eq!(path_from_buffer(&arguments), Path::new("--example"));
    }
}
