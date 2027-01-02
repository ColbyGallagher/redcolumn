; Stopping hosting before the app is replaced or removed.
!include "${__FILEDIR__}\installer-hosting.nsh"

; Windows Explorer context-menu entries for redcolumn Stapler / Combine (#594).
; Installed per-user under HKCU (no UAC elevation needed, matching perMachine: false).
; Two direct items on supported extensions (PDF, pictures, DWG/DXF):
;   - "Combine Files in redcolumn" -> redcolumn.exe --combine "%1"
;   - "Convert Files in redcolumn" -> redcolumn.exe --convert "%1"
; MultiSelectModel="Player" allows selecting >15 files in Explorer; the app's single-instance
; StaplerBatcher coalesces the per-file invocations into one wizard or Stapler queue.

!macro RegisterRedcolumnContextMenu EXT COMBINE_LABEL CONVERT_LABEL
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnCombine" "" "${COMBINE_LABEL}"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnCombine" "Icon" '"$INSTDIR\redcolumn.exe",0'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnCombine" "MultiSelectModel" "Player"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnCombine\command" "" '"$INSTDIR\redcolumn.exe" --combine "%1"'

  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnConvert" "" "${CONVERT_LABEL}"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnConvert" "Icon" '"$INSTDIR\redcolumn.exe",0'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnConvert" "MultiSelectModel" "Player"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnConvert\command" "" '"$INSTDIR\redcolumn.exe" --convert "%1"'
!macroend

!macro UnregisterRedcolumnContextMenu EXT
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnCombine"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\RedcolumnConvert"
!macroend

!macro customInstall
  ; Localize context menu labels to match installerLanguages (en_US=1033, de_DE=1031, fr_FR=1036).
  StrCpy $0 "Combine Files in redcolumn"
  StrCpy $1 "Convert Files in redcolumn"
  ${If} $LANGUAGE == 1031
    StrCpy $0 "Dateien in redcolumn zusammenführen"
    StrCpy $1 "Dateien in redcolumn konvertieren"
  ${ElseIf} $LANGUAGE == 1036
    StrCpy $0 "Combiner les fichiers dans redcolumn"
    StrCpy $1 "Convertir les fichiers dans redcolumn"
  ${EndIf}

  !insertmacro RegisterRedcolumnContextMenu "pdf" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "png" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "jpg" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "jpeg" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "gif" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "bmp" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "webp" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "dwg" "$0" "$1"
  !insertmacro RegisterRedcolumnContextMenu "dxf" "$0" "$1"

  ; Windows Explorer "print" and "printto" shell verbs for PDF files (#748).
  ; Registered on both the electron-builder ProgID ("PDF") and Applications\redcolumn.exe
  ; (used when a user picks redcolumn.exe directly via "Open with -> Choose another app").
  ; Leaving the "print" key's default value empty lets Windows show its localized "Print" label.
  WriteRegStr HKCU "Software\Classes\PDF\shell\print\command" "" '"$INSTDIR\redcolumn.exe" --print "%1"'
  WriteRegStr HKCU "Software\Classes\PDF\shell\printto\command" "" '"$INSTDIR\redcolumn.exe" --print-to "%2" "%1"'

  WriteRegStr HKCU "Software\Classes\Applications\redcolumn.exe\shell" "" "open"
  WriteRegStr HKCU "Software\Classes\Applications\redcolumn.exe\shell\open\command" "" '"$INSTDIR\redcolumn.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\redcolumn.exe\shell\print\command" "" '"$INSTDIR\redcolumn.exe" --print "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\redcolumn.exe\shell\printto\command" "" '"$INSTDIR\redcolumn.exe" --print-to "%2" "%1"'

  !ifmacrodef UPDATEFILEASSOC
    !insertmacro UPDATEFILEASSOC
  !endif
!macroend

!macro customUnInstall
  !insertmacro hostingUninstall

  !insertmacro UnregisterRedcolumnContextMenu "pdf"
  !insertmacro UnregisterRedcolumnContextMenu "png"
  !insertmacro UnregisterRedcolumnContextMenu "jpg"
  !insertmacro UnregisterRedcolumnContextMenu "jpeg"
  !insertmacro UnregisterRedcolumnContextMenu "gif"
  !insertmacro UnregisterRedcolumnContextMenu "bmp"
  !insertmacro UnregisterRedcolumnContextMenu "webp"
  !insertmacro UnregisterRedcolumnContextMenu "dwg"
  !insertmacro UnregisterRedcolumnContextMenu "dxf"

  DeleteRegKey HKCU "Software\Classes\PDF\shell\print"
  DeleteRegKey HKCU "Software\Classes\PDF\shell\printto"
  DeleteRegKey HKCU "Software\Classes\Applications\redcolumn.exe"

  !ifmacrodef UPDATEFILEASSOC
    !insertmacro UPDATEFILEASSOC
  !endif
!macroend
