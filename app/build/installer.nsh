; Eve one-click installer presentation (option A3).
;
; electron-builder inserts this file ahead of its own NSIS templates through
; build.nsisWeb.include. It changes only how the one-click INSTFILES page looks.
; Identity, install root, registry keys, upgrade handling, and the uninstaller
; stay with the pinned electron-builder templates.
;
; How the page is built:
; - MUI_PAGE_CUSTOMFUNCTION_SHOW restyles the first MUI page, which is the
;   one-click INSTFILES page, before the install section starts.
; - The template then calls `SpiderBanner::Show /MODERN`. That plugin shrinks
;   the window to electron-builder's compact banner, lays its own dialog (icon,
;   "Installing, please wait...", a green bar) over the page, hides the native
;   progress bar and paints a blue bar at that bar's rect. The show callback
;   parks the native bar at zero size, so the painted bar is zero-sized too.
;   customCheckAppRunning, the first hook after SpiderBanner, hides the banner
;   dialog, restores the branded window and the native bar, and then runs the
;   template's own app-running check.
; - The web-package download calls are wrapped by before-pack.cjs. Inetc owns
;   the bar, status and Cancel during the transfer, and NSIS owns extraction.
;
; The uninstaller build (BUILD_UNINSTALLER) skips this whole file.

!ifndef BUILD_UNINSTALLER

!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "nsDialogs.nsh"

; Lay out in physical pixels so text and the hero art stay sharp at 125-200%.
ManifestDPIAware true

!define EVE_BG_RGB F6F2EC
!define EVE_INK_RGB 2B2725
!define EVE_BG 0x${EVE_BG_RGB}
!define EVE_INK 0x${EVE_INK_RGB}
!define EVE_MUTED 0x6B635D
; Progress colors are COLORREF values (0x00BBGGRR).
!define EVE_BAR_COLORREF 0x0025272B
!define EVE_TRACK_COLORREF 0x00CFDCE6

; Logical layout at 96 DPI. EveScale converts it to the current DPI.
!define EVE_CLIENT_W 720
!define EVE_CLIENT_H 440
!define EVE_COL_X 312
!define EVE_COL_W 384
!define EVE_PAGE_Y 210
!define EVE_PAGE_H 122
!define EVE_BAR_Y 6
!define EVE_BAR_H 8
!define EVE_STATUS_Y 30
!define EVE_STATUS_H 23

!define EVE_SS_TEXT 0x50000080 ; WS_CHILD|WS_VISIBLE|SS_NOPREFIX
!define EVE_SS_BITMAP 0x5000000E ; WS_CHILD|WS_VISIBLE|SS_BITMAP
!define EVE_DOWNLOAD_STYLE_MS 100

Var evePage
Var eveDpi
Var eveBarX
Var eveBarY
Var eveBarW
Var eveBarH
Var eveWinX
Var eveWinY
Var eveWinW
Var eveWinH
Var eveDownloadTimerHost

!macro EVE_SCALE OUT VALUE
  IntOp ${OUT} ${VALUE} * $eveDpi
  IntOp ${OUT} ${OUT} / 96
!macroend
!define EveScale "!insertmacro EVE_SCALE"

!macro EVE_HIDE PARENT ID
  GetDlgItem $0 ${PARENT} ${ID}
  ShowWindow $0 ${SW_HIDE}
!macroend

; Moves child ID of PARENT to a logical rect.
!macro EVE_PLACE PARENT ID X Y W H
  GetDlgItem $0 ${PARENT} ${ID}
  ${EveScale} $R6 ${X}
  ${EveScale} $R7 ${Y}
  ${EveScale} $R8 ${W}
  ${EveScale} $R9 ${H}
  System::Call 'user32::SetWindowPos(p r0, p 0, i R6, i R7, i R8, i R9, i 0x14)'
!macroend

; Creates a static text control at a logical rect and leaves its handle in $0.
!macro EVE_LABEL PARENT TEXT X Y W H FONT COLOR
  ${EveScale} $R6 ${X}
  ${EveScale} $R7 ${Y}
  ${EveScale} $R8 ${W}
  ${EveScale} $R9 ${H}
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "${TEXT}", i ${EVE_SS_TEXT}, i R6, i R7, i R8, i R9, p ${PARENT}, p 0, p 0, p 0) p .r0'
  SendMessage $0 ${WM_SETFONT} ${FONT} 0
  SetCtlColors $0 ${COLOR} ${EVE_BG}
!macroend

; Flat dark bar on a light track. Takes the HWND in $0 and uses $1 as scratch.
!macro EVE_STYLE_PROGRESS
  System::Call 'uxtheme::SetWindowTheme(p r0, w " ", w " ")'
  System::Call 'user32::GetWindowLongW(p r0, i -16) i .r1'
  IntOp $1 $1 & 0xFF7FFFFF ; clear WS_BORDER
  IntOp $1 $1 | 0x00000001 ; PBS_SMOOTH
  System::Call 'user32::SetWindowLongW(p r0, i -16, i r1)'
  System::Call 'user32::GetWindowLongW(p r0, i -20) i .r1'
  IntOp $1 $1 & 0xFFFDFDFF ; clear WS_EX_CLIENTEDGE and WS_EX_STATICEDGE
  System::Call 'user32::SetWindowLongW(p r0, i -20, i r1)'
  SendMessage $0 0x0409 0 ${EVE_BAR_COLORREF} ; PBM_SETBARCOLOR
  SendMessage $0 0x2001 0 ${EVE_TRACK_COLORREF} ; PBM_SETBKCOLOR
!macroend

!define MUI_PAGE_CUSTOMFUNCTION_SHOW eveInstFilesShow

Function eveInstFilesShow
  ; Physical pixels per logical inch for this system-DPI-aware process.
  System::Call 'user32::GetDC(p 0) p .r0'
  System::Call 'gdi32::GetDeviceCaps(p r0, i 88) i .r1'
  System::Call 'user32::ReleaseDC(p 0, p r0)'
  StrCpy $eveDpi $1
  ${If} $eveDpi < 96
    StrCpy $eveDpi 96
  ${EndIf}

  FindWindow $evePage "#32770" "" $HWNDPARENT

  ; No caption icon. The taskbar keeps the application icon.
  System::Call '*(i 2, i 2) p .r9'
  System::Call 'uxtheme::SetWindowThemeAttribute(p $HWNDPARENT, i 1, p r9, i 8)'
  System::Free $9

  ; Grow the window to the branded size and keep it centred where NSIS put it.
  System::Call '*(i, i, i, i) p .r9'
  System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r9)'
  System::Call '*$9(i .r1, i .r2, i .r3, i .r4)'
  System::Call 'user32::GetClientRect(p $HWNDPARENT, p r9)'
  System::Call '*$9(i .r0, i .r0, i .r5, i .r6)'
  System::Free $9
  IntOp $7 $3 - $1
  IntOp $8 $4 - $2
  IntOp $5 $7 - $5
  IntOp $6 $8 - $6
  ${EveScale} $R0 ${EVE_CLIENT_W}
  ${EveScale} $R1 ${EVE_CLIENT_H}
  IntOp $R0 $R0 + $5
  IntOp $R1 $R1 + $6
  IntOp $R2 $R0 - $7
  IntOp $R2 $R2 / 2
  IntOp $R2 $1 - $R2
  IntOp $R3 $R1 - $8
  IntOp $R3 $R3 / 2
  IntOp $R3 $2 - $R3
  ${If} $R2 < 0
    StrCpy $R2 0
  ${EndIf}
  ${If} $R3 < 0
    StrCpy $R3 0
  ${EndIf}
  StrCpy $eveWinX $R2
  StrCpy $eveWinY $R3
  StrCpy $eveWinW $R0
  StrCpy $eveWinH $R1
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i R2, i R3, i R0, i R1, i 0x14)'

  ; Drop the stock MUI chrome: header strip, header icon, lines, branding and
  ; the buttons. NSIS keeps Cancel (2) disabled for the whole install; inetc
  ; shows its own working Cancel during the download.
  !insertmacro EVE_HIDE $HWNDPARENT 1
  !insertmacro EVE_HIDE $HWNDPARENT 2
  !insertmacro EVE_HIDE $HWNDPARENT 3
  !insertmacro EVE_HIDE $HWNDPARENT 1018
  !insertmacro EVE_HIDE $HWNDPARENT 1028
  !insertmacro EVE_HIDE $HWNDPARENT 1034
  !insertmacro EVE_HIDE $HWNDPARENT 1035
  !insertmacro EVE_HIDE $HWNDPARENT 1036
  !insertmacro EVE_HIDE $HWNDPARENT 1037
  !insertmacro EVE_HIDE $HWNDPARENT 1038
  !insertmacro EVE_HIDE $HWNDPARENT 1039
  !insertmacro EVE_HIDE $HWNDPARENT 1044
  !insertmacro EVE_HIDE $HWNDPARENT 1045
  !insertmacro EVE_HIDE $HWNDPARENT 1256

  SetCtlColors $HWNDPARENT ${EVE_INK} ${EVE_BG}
  SetCtlColors $evePage ${EVE_INK} ${EVE_BG}

  ; Segoe UI Variable ships with Windows 11. Windows 10 falls back to Segoe UI.
  ClearErrors
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts" "Segoe UI Variable (TrueType)"
  ${If} $0 != ""
    CreateFont $R0 "Segoe UI Variable Display" 27 700
    CreateFont $R1 "Segoe UI Variable Text" 12 400
    CreateFont $R2 "Segoe UI Variable Text" 10 400
  ${Else}
    CreateFont $R0 "Segoe UI" 26 700
    CreateFont $R1 "Segoe UI" 12 400
    CreateFont $R2 "Segoe UI" 10 400
  ${EndIf}
  ClearErrors

  ; Hero mascot, from the bitmap closest to the current scale.
  InitPluginsDir
  ${If} $eveDpi <= 96
    File "/oname=$PLUGINSDIR\eveHero.bmp" "${__FILEDIR__}\installerHero-100.bmp"
  ${ElseIf} $eveDpi <= 144
    File "/oname=$PLUGINSDIR\eveHero.bmp" "${__FILEDIR__}\installerHero-150.bmp"
  ${Else}
    File "/oname=$PLUGINSDIR\eveHero.bmp" "${__FILEDIR__}\installerHero-200.bmp"
  ${EndIf}
  ${EveScale} $R8 240
  ${EveScale} $R9 300
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\eveHero.bmp", i 0, i R8, i R9, i 0x10) p .r1'
  ${EveScale} $R6 40
  ${EveScale} $R7 56
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i ${EVE_SS_BITMAP}, i R6, i R7, i R8, i R9, p $HWNDPARENT, p 0, p 0, p 0) p .r0'
  SendMessage $0 0x0172 0 $1 ; STM_SETIMAGE, IMAGE_BITMAP

  !insertmacro EVE_LABEL $HWNDPARENT "Installing Eve" ${EVE_COL_X} 108 ${EVE_COL_W} 52 $R0 ${EVE_INK}
  !insertmacro EVE_LABEL $HWNDPARENT "Preparing your local transcription engine" ${EVE_COL_X} 164 ${EVE_COL_W} 26 $R1 ${EVE_MUTED}
  !insertmacro EVE_LABEL $HWNDPARENT "Private by design   ·   Runs locally   ·   No account required" 40 398 520 22 $R2 ${EVE_MUTED}

  ; Progress area: the INSTFILES page itself, moved under the subtitle.
  ${EveScale} $R6 ${EVE_COL_X}
  ${EveScale} $R7 ${EVE_PAGE_Y}
  ${EveScale} $R8 ${EVE_COL_W}
  ${EveScale} $R9 ${EVE_PAGE_H}
  System::Call 'user32::SetWindowPos(p $evePage, p 0, i R6, i R7, i R8, i R9, i 0x14)'

  ; The page never shows details; park them at zero size so nothing reappears.
  !insertmacro EVE_HIDE $evePage 1016
  !insertmacro EVE_PLACE $evePage 1016 0 0 0 0
  !insertmacro EVE_HIDE $evePage 1027
  !insertmacro EVE_PLACE $evePage 1027 0 0 0 0

  GetDlgItem $0 $evePage 1004
  !insertmacro EVE_STYLE_PROGRESS
  ${EveScale} $eveBarX 0
  ${EveScale} $eveBarY ${EVE_BAR_Y}
  ${EveScale} $eveBarW ${EVE_COL_W}
  ${EveScale} $eveBarH ${EVE_BAR_H}
  ; Zero size until customCheckAppRunning; SpiderBanner copies this rect.
  System::Call 'user32::SetWindowPos(p r0, p 0, i $eveBarX, i $eveBarY, i 0, i 0, i 0x34)'

  ; Native status line for the setup and extraction phases.
  !insertmacro EVE_PLACE $evePage 1006 0 ${EVE_STATUS_Y} ${EVE_COL_W} ${EVE_STATUS_H}
  SendMessage $0 ${WM_SETFONT} $R1 0
  SetCtlColors $0 ${EVE_INK} ${EVE_BG}
  SendMessage $0 ${WM_SETTEXT} 0 "STR:Setting up Eve on this PC…"
  System::Call 'user32::RedrawWindow(p $HWNDPARENT, p 0, p 0, i 0x0585)'
FunctionEnd

; Expand from customHeader so electron-builder has registered its plugin directory.
!macro EVE_DOWNLOAD_UI
; Inetc pumps messages on the install thread, which owns the nsDialogs timer.
Function eveStyleDownload
  Push $0
  Push $1
  Push $2
  FindWindow $2 "#32770" "" $evePage
  FindWindow $0 "msctls_progress32" "" $2
  ${If} $2 <> 0
  ${AndIf} $0 <> 0
    !insertmacro EVE_STYLE_PROGRESS
    ; Inetc centers its child dialog by default. Give it the page's origin
    ; and the transfer bar the same pixel rectangle as the native setup bar.
    ${EveScale} $1 ${EVE_PAGE_H}
    System::Call 'user32::SetWindowPos(p r2, p 0, i 0, i 0, i $eveBarW, i r1, i 0x14)'
    System::Call 'user32::SetWindowPos(p r0, p 0, i $eveBarX, i $eveBarY, i $eveBarW, i $eveBarH, i 0x14)'
    Push $R6
    Push $R7
    Push $R8
    Push $R9
    !insertmacro EVE_PLACE $2 1001 0 ${EVE_STATUS_Y} ${EVE_COL_W} ${EVE_STATUS_H} ; IDC_STATIC1
    !insertmacro EVE_PLACE $2 2 272 72 112 28 ; IDCANCEL
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
    ${NSD_KillTimer} eveStyleDownload
    ShowWindow $evePage ${SW_SHOWNA}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function eveBeginDownload
  Push $0
  Push $1
  !insertmacro EVE_HIDE $evePage 1004
  !insertmacro EVE_HIDE $evePage 1006
  ; The INSTFILES page is not an nsDialogs page. Create one private timer host
  ; without displaying it or leaving nsDialogs in charge of the wizard. Every
  ; later download, including Retry, reuses it: nsDialogs frees what Create
  ; allocates only when its own page closes. Windows destroys the host when the
  ; install thread ends. 0 means the host is unavailable.
  ${If} $eveDownloadTimerHost == ""
    System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i 4) p .r1' ; DWLP_DLGPROC on x86
    nsDialogs::Create 1018
    Pop $eveDownloadTimerHost
    ${If} $eveDownloadTimerHost == "error"
      StrCpy $eveDownloadTimerHost 0
    ${Else}
      System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i 4, p r1)'
      ; Use a message-only host so INetC still discovers the real INSTFILES page.
      System::Call 'user32::SetParent(p $eveDownloadTimerHost, p -3) p .r0' ; HWND_MESSAGE
      ${If} $0 = 0
        System::Call 'user32::DestroyWindow(p $eveDownloadTimerHost)'
        StrCpy $eveDownloadTimerHost 0
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $eveDownloadTimerHost <> 0
    ; nsDialogs replaces the timer on this same window and ID with its
    ; callback, but reports no result. Check the initial allocation ourselves.
    GetFunctionAddress $0 eveStyleDownload
    System::Call 'user32::SetTimer(p $eveDownloadTimerHost, p r0, i ${EVE_DOWNLOAD_STYLE_MS}, p 0) p .r0'
    ; Without a timer, keep INetC's progress and Cancel usable on the visible page.
    ${If} $0 <> 0
      ${NSD_CreateTimer} eveStyleDownload ${EVE_DOWNLOAD_STYLE_MS}
      ; The transfer dialog cannot paint while its parent is hidden.
      ShowWindow $evePage ${SW_HIDE}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function eveEndDownload
  Push $0
  ${If} $eveDownloadTimerHost <> 0
    ${NSD_KillTimer} eveStyleDownload
  ${EndIf}
  GetDlgItem $0 $evePage 1006
  SendMessage $0 ${WM_SETTEXT} 0 "STR:Setting up Eve on this PC…"
  ShowWindow $0 ${SW_SHOWNA}
  GetDlgItem $0 $evePage 1004
  ShowWindow $0 ${SW_SHOWNA}
  ; Also restore the page if the call returned before the styling timer ran.
  ShowWindow $evePage ${SW_SHOWNA}
  Pop $0
FunctionEnd
!macroend

; Runs right after SpiderBanner::Show on the install thread. Hides SpiderBanner's
; banner dialog and puts the branded page back.
Function eveShowProgressBar
  ${If} $evePage <> 0
    Push $0
    Push $1
    ; Every #32770 child except the INSTFILES page belongs to SpiderBanner.
    StrCpy $1 0
    ${Do}
      FindWindow $1 "#32770" "" $HWNDPARENT $1
      ${If} $1 = 0
        ${ExitDo}
      ${EndIf}
      ${If} $1 != $evePage
        ShowWindow $1 ${SW_HIDE}
      ${EndIf}
    ${Loop}
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i $eveWinX, i $eveWinY, i $eveWinW, i $eveWinH, i 0x14)'
    ShowWindow $evePage ${SW_SHOW}
    GetDlgItem $0 $evePage 1004
    System::Call 'user32::SetWindowPos(p r0, p 0, i $eveBarX, i $eveBarY, i $eveBarW, i $eveBarH, i 0x54)'
    System::Call 'user32::RedrawWindow(p $HWNDPARENT, p 0, p 0, i 0x0585)'
    Pop $1
    Pop $0
  ${EndIf}
FunctionEnd

; customCheckAppRunning replaces the template's default app-running check, so it
; must run that default itself. allowOnlyOneInstallerInstance.nsh skips these
; two declarations whenever this hook exists; customHeader restores them.
!macro customHeader
  !include "getProcessInfo.nsh"
  Var pid
  !insertmacro EVE_DOWNLOAD_UI
!macroend

!macro customCheckAppRunning
  ${IfNot} ${Silent}
    Call eveShowProgressBar
  ${EndIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!endif ; BUILD_UNINSTALLER
