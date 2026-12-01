; Eve one-click INSTFILES page (installer option A3).
;
; Included from the customHeader macro in installer.nsh, after MUI2 and the
; electron-builder templates. The installer pass only: the uninstaller pass
; never includes this file.
;
; The page keeps every native control that does real work: the NSIS progress
; bar (1004), the status line (1006), the details list (1016) that inetc uses
; to place its download panel, and the system Cancel button (2). It only moves
; and recolours them and adds static text and the mascot bitmap around them.

!include "LogicLib.nsh"
!include "WinMessages.nsh"

; Palette, shared with the mascot art (app/build/eve-mascot.svg).
!define EVE_INK 0x2B2725
!define EVE_MUTED 0x6B645E
!define EVE_PAPER 0xF6F2EC
; The same colours as COLORREF (0x00BBGGRR) for Win32 calls.
!define EVE_INK_REF 0x0025272B
!define EVE_PAPER_REF 0x00ECF2F6
!define EVE_TRACK_REF 0x00CFDCE6

; Layout in 96-DPI pixels. Scaled to the system DPI at runtime.
!define EVE_CLIENT_W 640
!define EVE_CLIENT_H 400
!define EVE_FOOTER_H 56
!define EVE_HERO_X 28
!define EVE_HERO_Y 22
!define EVE_HERO_W 240
!define EVE_HERO_H 300
!define EVE_TEXT_X 290
!define EVE_TEXT_W 322

; Static control styles.
!define EVE_SS_TEXT 0x50004080   ; WS_CHILD | WS_VISIBLE | SS_ENDELLIPSIS | SS_NOPREFIX
!define EVE_SS_BACKGROUND 0x54000000   ; WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS
!define EVE_SS_HERO 0x5000020E   ; WS_CHILD | WS_VISIBLE | SS_CENTERIMAGE | SS_BITMAP

Var eveDpi
Var eveTitleFont
Var eveBodyFont
Var eveSmallFont

; OUT = VALUE * dpi / 96
!macro EVE_SCALE OUT VALUE
  IntOp ${OUT} ${VALUE} * $eveDpi
  IntOp ${OUT} ${OUT} / 96
!macroend

; Move and size HWND to a 96-DPI rectangle. Clobbers $R6-$R9.
!macro EVE_PLACE HWND X Y W H
  !insertmacro EVE_SCALE $R6 ${X}
  !insertmacro EVE_SCALE $R7 ${Y}
  !insertmacro EVE_SCALE $R8 ${W}
  !insertmacro EVE_SCALE $R9 ${H}
  System::Call "user32::SetWindowPos(p ${HWND}, p 0, i R6, i R7, i R8, i R9, i 0x14)"
!macroend

; Create an empty STATIC child of PARENT at a 96-DPI rectangle; handle in OUT.
; Clobbers $R6-$R9.
!macro EVE_STATIC OUT PARENT STYLE X Y W H
  !insertmacro EVE_SCALE $R6 ${X}
  !insertmacro EVE_SCALE $R7 ${Y}
  !insertmacro EVE_SCALE $R8 ${W}
  !insertmacro EVE_SCALE $R9 ${H}
  System::Call "user32::CreateWindowExW(i 0, w 'STATIC', w '', i ${STYLE}, i R6, i R7, i R8, i R9, p ${PARENT}, p 0, p 0, p 0) p .s"
  Pop ${OUT}
!macroend

; A text label with the given font and colours.
!macro EVE_LABEL PARENT TEXT FONT COLOR X Y W H
  !insertmacro EVE_STATIC $R5 ${PARENT} ${EVE_SS_TEXT} ${X} ${Y} ${W} ${H}
  SetCtlColors $R5 ${COLOR} ${EVE_PAPER}
  SendMessage $R5 ${WM_SETFONT} ${FONT} 1
  SendMessage $R5 ${WM_SETTEXT} 0 "STR:${TEXT}"
!macroend

; A paper-coloured backdrop that fills PARENT and sits below its siblings.
!macro EVE_BACKDROP PARENT W H
  !insertmacro EVE_STATIC $R5 ${PARENT} ${EVE_SS_BACKGROUND} 0 0 ${W} ${H}
  SetCtlColors $R5 ${EVE_INK} ${EVE_PAPER}
  ; HWND_BOTTOM, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
  System::Call "user32::SetWindowPos(p R5, p 1, i 0, i 0, i 0, i 0, i 0x13)"
!macroend

Function eveCreateFonts
  ; Segoe UI Variable ships with Windows 11; older systems fall back to Segoe UI.
  ${If} ${FileExists} "$FONTS\SegUIVar.ttf"
    CreateFont $eveTitleFont "Segoe UI Variable Display" 28 700
    CreateFont $eveBodyFont "Segoe UI Variable Text" 12 400
    CreateFont $eveSmallFont "Segoe UI Variable Text" 9 400
  ${Else}
    CreateFont $eveTitleFont "Segoe UI" 28 700
    CreateFont $eveBodyFont "Segoe UI" 12 400
    CreateFont $eveSmallFont "Segoe UI" 9 400
  ${EndIf}
FunctionEnd

Function eveReadDpi
  System::Call "user32::GetDC(p 0) p .r1"
  System::Call "gdi32::GetDeviceCaps(p r1, i 88) i .r0"   ; LOGPIXELSX
  System::Call "user32::ReleaseDC(p 0, p r1)"
  StrCpy $eveDpi $0
  ${If} $eveDpi < 96
    StrCpy $eveDpi 96
  ${EndIf}
FunctionEnd

; Resize the outer window to the Eve client size and centre it in the work area.
Function eveSizeWindow
  System::Call "*(i, i, i, i) p .r9"
  System::Call "user32::GetWindowRect(p $HWNDPARENT, p r9)"
  System::Call "*$9(i .r1, i .r2, i .r3, i .r4)"
  System::Call "user32::GetClientRect(p $HWNDPARENT, p r9)"
  System::Call "*$9(i, i, i .r5, i .r6)"
  IntOp $3 $3 - $1
  IntOp $3 $3 - $5   ; non-client width
  IntOp $4 $4 - $2
  IntOp $4 $4 - $6   ; non-client height
  !insertmacro EVE_SCALE $5 ${EVE_CLIENT_W}
  !insertmacro EVE_SCALE $6 ${EVE_CLIENT_H}
  IntOp $3 $3 + $5   ; window width
  IntOp $4 $4 + $6   ; window height
  System::Call "user32::SystemParametersInfoW(i 0x30, i 0, p r9, i 0)"   ; SPI_GETWORKAREA
  System::Call "*$9(i .r1, i .r2, i .r7, i .r8)"
  System::Free $9
  IntOp $7 $7 - $1
  IntOp $7 $7 - $3
  IntOp $7 $7 / 2
  IntOp $7 $7 + $1
  ${If} $7 < $1
    StrCpy $7 $1
  ${EndIf}
  IntOp $8 $8 - $2
  IntOp $8 $8 - $4
  IntOp $8 $8 / 2
  IntOp $8 $8 + $2
  ${If} $8 < $2
    StrCpy $8 $2
  ${EndIf}
  System::Call "user32::SetWindowPos(p $HWNDPARENT, p 0, i r7, i r8, i r3, i r4, i 0x14)"
FunctionEnd

; Hide the MUI header, branding text, separators and Back/Next. Keep Cancel (2)
; and the inner page dialog.
Function eveHideChrome
  System::Call "user32::GetWindow(p $HWNDPARENT, i 5) p .r1"   ; GW_CHILD
  ${DoWhile} $1 <> 0
    System::Call "user32::GetDlgCtrlID(p r1) i .r2"
    System::Call "user32::GetClassNameW(p r1, w .r3, i ${NSIS_MAX_STRLEN})"
    ${If} $2 <> 2
    ${AndIf} $3 != "#32770"
      ShowWindow $1 ${SW_HIDE}
    ${EndIf}
    System::Call "user32::GetWindow(p r1, i 2) p .r1"   ; GW_HWNDNEXT
  ${Loop}
FunctionEnd

; Window chrome: no caption icon (the big mascot is the brand), and on
; Windows 11 a paper-coloured caption so the frame reads as one surface.
Function eveStyleCaption
  ; WTA_NONCLIENT, WTA_OPTIONS { dwFlags = WTNCA_NODRAWICON, dwMask = WTNCA_NODRAWICON }
  System::Call "*(i 2, i 2) p .r1"
  System::Call "uxtheme::SetWindowThemeAttribute(p $HWNDPARENT, i 1, p r1, i 8)"
  System::Free $1
  ; DWMWA_CAPTION_COLOR (35) and DWMWA_TEXT_COLOR (36). Ignored before Windows 11.
  System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i ${EVE_PAPER_REF}, i 4)"
  System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 36, *i ${EVE_INK_REF}, i 4)"
FunctionEnd

Function eveInstFilesShow
  InitPluginsDir
  ; The section turns details off too; doing it here keeps the hero
  ; extraction ("Extract: ...") out of the status line.
  SetDetailsPrint none
  Call eveReadDpi
  Call eveCreateFonts
  Call eveStyleCaption
  Call eveHideChrome
  Call eveSizeWindow

  ; --- Inner INSTFILES page: everything above the footer.
  FindWindow $0 "#32770" "" $HWNDPARENT
  !define /math EVE_PAGE_H ${EVE_CLIENT_H} - ${EVE_FOOTER_H}
  !insertmacro EVE_PLACE $0 0 0 ${EVE_CLIENT_W} ${EVE_PAGE_H}

  ; Mascot hero. Pick the bitmap made for this DPI, or the next larger one,
  ; and let LoadImage scale it to the exact box.
  ${If} $eveDpi > 144
    File "/oname=$PLUGINSDIR\eve-hero.bmp" "${BUILD_RESOURCES_DIR}\installerHero-200.bmp"
  ${ElseIf} $eveDpi > 96
    File "/oname=$PLUGINSDIR\eve-hero.bmp" "${BUILD_RESOURCES_DIR}\installerHero-150.bmp"
  ${Else}
    File "/oname=$PLUGINSDIR\eve-hero.bmp" "${BUILD_RESOURCES_DIR}\installerHero-100.bmp"
  ${EndIf}
  !insertmacro EVE_STATIC $1 $0 ${EVE_SS_HERO} ${EVE_HERO_X} ${EVE_HERO_Y} ${EVE_HERO_W} ${EVE_HERO_H}
  SetCtlColors $1 ${EVE_INK} ${EVE_PAPER}
  !insertmacro EVE_SCALE $3 ${EVE_HERO_W}
  !insertmacro EVE_SCALE $4 ${EVE_HERO_H}
  ; IMAGE_BITMAP, LR_LOADFROMFILE
  System::Call "user32::LoadImageW(p 0, w '$PLUGINSDIR\eve-hero.bmp', i 0, i r3, i r4, i 0x10) p .r2"
  SendMessage $1 0x172 0 $2   ; STM_SETIMAGE, IMAGE_BITMAP
  !insertmacro EVE_PLACE $1 ${EVE_HERO_X} ${EVE_HERO_Y} ${EVE_HERO_W} ${EVE_HERO_H}

  ; Title and subtitle.
  !insertmacro EVE_LABEL $0 "Installing Eve" $eveTitleFont ${EVE_INK} ${EVE_TEXT_X} 88 ${EVE_TEXT_W} 52
  !insertmacro EVE_LABEL $0 "Preparing your local transcription engine" $eveBodyFont ${EVE_MUTED} ${EVE_TEXT_X} 142 ${EVE_TEXT_W} 24

  ; Native progress bar: flat ink bar on a light track.
  GetDlgItem $1 $0 1004
  System::Call "uxtheme::SetWindowTheme(p r1, w ' ', w ' ')"
  System::Call "user32::GetWindowLongW(p r1, i -20) i .r2"   ; GWL_EXSTYLE
  IntOp $3 0x20200 ~   ; ~(WS_EX_STATICEDGE | WS_EX_CLIENTEDGE)
  IntOp $2 $2 & $3
  System::Call "user32::SetWindowLongW(p r1, i -20, i r2)"
  System::Call "user32::GetWindowLongW(p r1, i -16) i .r2"   ; GWL_STYLE
  IntOp $3 0x800000 ~   ; ~WS_BORDER
  IntOp $2 $2 & $3
  System::Call "user32::SetWindowLongW(p r1, i -16, i r2)"
  SendMessage $1 0x409 0 ${EVE_INK_REF}    ; PBM_SETBARCOLOR
  SendMessage $1 0x2001 0 ${EVE_TRACK_REF} ; PBM_SETBKCOLOR
  !insertmacro EVE_PLACE $1 ${EVE_TEXT_X} 186 300 8
  ; SWP_FRAMECHANGED so the removed border is recalculated.
  System::Call "user32::SetWindowPos(p r1, p 0, i 0, i 0, i 0, i 0, i 0x37)"

  ; Native status line, under the bar.
  GetDlgItem $1 $0 1006
  SetCtlColors $1 ${EVE_INK} ${EVE_PAPER}
  SendMessage $1 ${WM_SETFONT} $eveBodyFont 1
  !insertmacro EVE_PLACE $1 ${EVE_TEXT_X} 204 ${EVE_TEXT_W} 24

  ; The details list stays hidden; inetc places its download panel over the
  ; list's rectangle, so keep that rectangle under the status line.
  GetDlgItem $1 $0 1016
  ShowWindow $1 ${SW_HIDE}
  !insertmacro EVE_PLACE $1 ${EVE_TEXT_X} 232 ${EVE_TEXT_W} 84
  GetDlgItem $1 $0 1027   ; "Show details"
  ShowWindow $1 ${SW_HIDE}

  !insertmacro EVE_BACKDROP $0 ${EVE_CLIENT_W} ${EVE_PAGE_H}

  ; --- Footer on the outer window: trust line and the system Cancel button.
  !define /math EVE_FOOTER_TEXT_Y ${EVE_PAGE_H} + 18
  !insertmacro EVE_LABEL $HWNDPARENT "Private by design · Runs locally · No account required" $eveSmallFont ${EVE_MUTED} 32 ${EVE_FOOTER_TEXT_Y} 440 20
  GetDlgItem $1 $HWNDPARENT 2
  !define /math EVE_FOOTER_BUTTON_Y ${EVE_PAGE_H} + 12
  !insertmacro EVE_PLACE $1 520 ${EVE_FOOTER_BUTTON_Y} 92 28
  !insertmacro EVE_BACKDROP $HWNDPARENT ${EVE_CLIENT_W} ${EVE_CLIENT_H}
  !undef EVE_PAGE_H
  !undef EVE_FOOTER_TEXT_Y
  !undef EVE_FOOTER_BUTTON_Y
FunctionEnd

; electron-builder shows SpiderBanner right before CHECK_APP_RUNNING. The
; banner is a child dialog that hides the INSTFILES page and shrinks the window
; to its own size. Hide it, show the Eve page again and restore the Eve window
; size. This runs inside the install section, so it keeps every register.
Function eveHideSpiderBanner
  ${IfNot} ${Silent}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9
    Push $R6
    Push $R7
    Push $R8
    Push $R9
    FindWindow $0 "#32770" "" $HWNDPARENT
    FindWindow $1 "#32770" "" $HWNDPARENT $0
    ${If} $1 <> 0
      ShowWindow $1 ${SW_HIDE}
    ${EndIf}
    Call eveSizeWindow
    !define /math EVE_PAGE_H ${EVE_CLIENT_H} - ${EVE_FOOTER_H}
    !insertmacro EVE_PLACE $0 0 0 ${EVE_CLIENT_W} ${EVE_PAGE_H}
    !undef EVE_PAGE_H
    ShowWindow $0 ${SW_SHOW}
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
FunctionEnd

!macro customCheckAppRunning
  Call eveHideSpiderBanner
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
