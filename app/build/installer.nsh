; Eve one-click installer presentation (installer option A3).
;
; electron-builder inserts this file (build.nsisWeb.include) into the common
; header of both makensis passes, before its own templates. Everything here is
; presentation only. It never changes the GUID, appId, install root, registry
; hive, install chain or upgrade path, and the uninstaller pass
; (BUILD_UNINSTALLER) skips all of it, so the uninstaller is built exactly as
; before.

!ifndef BUILD_UNINSTALLER
  ; Let Windows hand the installer the real system DPI so the page can pick the
  ; matching hero bitmap instead of being bitmap-stretched.
  ManifestDPIAware true

  ; In one-click mode the first MUI page is INSTFILES (oneClick.nsh), so this
  ; show callback restyles exactly that page.
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW eveInstFilesShow

  ; customHeader runs after MUI2 and the template includes, so the page code
  ; can use their macros. It lives in its own file to keep this hook small.
  !macro customHeader
    !include /CHARSET=UTF8 "${BUILD_RESOURCES_DIR}\eve-installer-ui.nsh"
  !macroend
!endif
