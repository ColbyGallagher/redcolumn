; Before a setup run by hand, or the uninstaller, closes anything: the running app is asked to stop
; hosting (--stop-hosting, src/host/startup.ts), and nothing is replaced or removed until the
; database has gone. The database is never ended from here, and its files are never touched.
;
; A silent run (/S) and an update the app started (--updated) skip this: the app has stopped hosting
; itself by then, and there is nobody to ask. So does the old uninstaller a setup runs, which gets
; both.

!ifndef HOSTING_FOLDER
  !define HOSTING_FOLDER "redcolumn-host" ; under %LOCALAPPDATA% (src/host/config.ts)
!endif
!ifndef HOSTING_WAIT_SECONDS
  !define HOSTING_WAIT_SECONDS 90
!endif

; Defining customCheckAppRunning leaves these two to us.
!include "getProcessInfo.nsh"
Var pid

; 10, plus 1 if a database of ours is running, 2 if the app installed for this user is, 4 if the one
; installed for everyone is. Anything else: it could not be told. By the path of each program, as a
; database that crashed leaves its postmaster.pid behind.
!define HOSTING_LOOK `try { $$p = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $$_.ExecutablePath }); $$n = 10; if ($$p | Where-Object { $$_.Name -eq 'postgres.exe' -and $$_.ExecutablePath.IndexOf('\${HOSTING_FOLDER}\', [StringComparison]::OrdinalIgnoreCase) -ge 0 }) { $$n += 1 }; if ($$p | Where-Object { $$_.ExecutablePath -eq $$env:RC_USER_APP }) { $$n += 2 }; if ($$p | Where-Object { $$_.ExecutablePath -eq $$env:RC_MACHINE_APP }) { $$n += 4 }; exit $$n } catch { exit 1 }`

; $3: whether our database runs, -1 if it could not be told. $4, $5: whether the app of this user, or
; of everyone, does; as last known if it could not be told.
!macro hostingLook
  nsExec::Exec /TIMEOUT=30000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -C "${HOSTING_LOOK}"`
  Pop $0
  StrCpy $3 -1
  ${If} $0 >= 10
  ${AndIf} $0 <= 17
    IntOp $0 $0 - 10
    IntOp $3 $0 & 1
    IntOp $4 $0 & 2
    IntOp $5 $0 & 4
  ${EndIf}
!macroend

; As the person at the desktop, also where this setup runs elevated, or as another account.
!macro hostingAsk
  ${If} $4 <> 0
    ${StdUtils.ExecShellAsUser} $0 "$1" "open" "--stop-hosting"
  ${EndIf}
  ${If} $5 <> 0
  ${AndIf} $2 != $1
    ${StdUtils.ExecShellAsUser} $0 "$2" "open" "--stop-hosting"
  ${EndIf}
!macroend

!macro hostingFunction UN
  Function ${UN}stopHostingFirst
    ${If} ${Silent}
    ${OrIf} ${isUpdated}
      Return
    ${EndIf}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7

    ; Most people never host: without the folder there is nothing to look for. Not where this runs
    ; elevated, as the one who hosts may have another account.
    ${IfNot} ${UAC_IsAdmin}
      ReadEnvStr $0 LOCALAPPDATA
      ${If} $0 != ""
      ${AndIfNot} ${FileExists} "$0\${HOSTING_FOLDER}\*.*"
        Goto done
      ${EndIf}
    ${EndIf}

    ; Only a program the registry says redcolumn is installed as is ever started.
    ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $1 != ""
      StrCpy $1 "$1\${APP_EXECUTABLE_FILENAME}"
    ${EndIf}
    ReadRegStr $2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $2 != ""
      StrCpy $2 "$2\${APP_EXECUTABLE_FILENAME}"
    ${EndIf}
    System::Call 'kernel32::SetEnvironmentVariable(t "RC_USER_APP", t r1)'
    System::Call 'kernel32::SetEnvironmentVariable(t "RC_MACHINE_APP", t r2)'

    ; Where it cannot be told at first, nobody is kept from installing. Once the database was seen,
    ; only a look that finds it gone will do.
    StrCpy $4 0
    StrCpy $5 0
    !insertmacro hostingLook
    IntCmp $3 0 done done
    attempt:
      ; No app to ask: waiting would change nothing.
      IntOp $0 $4 + $5
      StrCmp $0 0 stuck
      Banner::show /NOUNLOAD "$(hostingStopping)"
      System::Call 'kernel32::GetTickCount()i.r6'
      StrCpy $7 0
    waiting:
      ; Asked again now and then: an app that was still starting did not hear the first time.
      IntOp $0 $7 % 10
      ${If} $0 = 0
        !insertmacro hostingAsk
      ${EndIf}
      IntOp $7 $7 + 1
      Sleep 1000
      !insertmacro hostingLook
      ${If} $3 <> 0
        System::Call 'kernel32::GetTickCount()i.r0'
        IntOp $0 $0 - $6
        IntCmp $0 ${HOSTING_WAIT_SECONDS}000 0 waiting 0
      ${EndIf}
      Banner::destroy
      StrCmp $3 0 done
    stuck:
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(hostingStillRunning)" /SD IDCANCEL IDRETRY retry
      Quit
    retry:
      !insertmacro hostingLook
      StrCmp $3 0 done attempt

    done:
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend

; After an uninstall by hand: the login item of this installation goes, and where there is hosted data
; the person is told where it is. Nothing of it is ever deleted. An update keeps both, and a silent
; uninstall says nothing.
!macro hostingUninstall
  Call un.forgetHosting
!macroend

; Every value of the Run key that starts this installation's program, with what Task Manager keeps of it.
!ifndef HOSTING_RUN
  !define HOSTING_RUN "Software\Microsoft\Windows\CurrentVersion\Run"
  !define HOSTING_APPROVED "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
!endif

!macro hostingForgetFunction
  Function un.forgetHosting
    ${If} ${isUpdated}
      Return
    ${EndIf}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6

    ; As Electron writes it, with the program quoted or not.
    StrCpy $4 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    StrLen $5 $4
    StrCpy $0 0
    value:
      EnumRegValue $1 HKCU "${HOSTING_RUN}" $0
      StrCmp $1 "" notice
      ReadRegStr $2 HKCU "${HOSTING_RUN}" $1
      StrCpy $3 $2 $5
      StrCmp $3 $4 ours
      StrLen $6 "$INSTDIR\${APP_EXECUTABLE_FILENAME} "
      StrCpy $3 $2 $6
      StrCmp $3 "$INSTDIR\${APP_EXECUTABLE_FILENAME} " ours
      IntOp $0 $0 + 1
      Goto value
    ours:
      ; The next one takes its place in the list, so the number stays.
      DeleteRegValue HKCU "${HOSTING_RUN}" $1
      DeleteRegValue HKCU "${HOSTING_APPROVED}" $1
      Goto value

    notice:
    ${If} ${Silent}
      Goto done
    ${EndIf}
    ReadEnvStr $0 LOCALAPPDATA
    StrCmp $0 "" done
    ; A host.json is in every workspace: the hosted one, one set aside and one kept.
    FindFirst $1 $2 "$0\${HOSTING_FOLDER}\instance*"
    folder:
      StrCmp $2 "" none
      IfFileExists "$0\${HOSTING_FOLDER}\$2\host.json" some
      FindNext $1 $2
      Goto folder
    some:
      FindClose $1
      MessageBox MB_OK|MB_ICONINFORMATION "$(hostingKept)$\r$\n$\r$\n$0\${HOSTING_FOLDER}" /SD IDOK
      Goto done
    none:
      FindClose $1

    done:
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend

!macro customHeader
  LangString hostingKept 1033 "Projects hosted on this computer have not been deleted. They are in this folder:"
  LangString hostingKept 1031 "Die auf diesem Computer gehosteten Projekte wurden nicht gelöscht. Sie befinden sich in diesem Ordner:"
  LangString hostingKept 1036 "Les projets hébergés sur cet ordinateur n’ont pas été supprimés. Ils se trouvent dans ce dossier :"
  LangString hostingStopping 1033 "Stopping hosting on this computer…"
  LangString hostingStopping 1031 "Hosting auf diesem Computer wird beendet…"
  LangString hostingStopping 1036 "Arrêt de l’hébergement sur cet ordinateur…"
  LangString hostingStillRunning 1033 "redcolumn is still hosting on this computer: its database has not stopped.$\r$\n$\r$\nOpen redcolumn, choose Stop hosting, then choose Retry. If redcolumn will not open, restart this computer.$\r$\n$\r$\nCancel closes this window and leaves redcolumn installed as it is."
  LangString hostingStillRunning 1031 "redcolumn hostet noch auf diesem Computer: Die Datenbank wurde nicht beendet.$\r$\n$\r$\nÖffnen Sie redcolumn, wählen Sie „Stop hosting“ und dann „Wiederholen“. Lässt sich redcolumn nicht öffnen, starten Sie den Computer neu.$\r$\n$\r$\n„Abbrechen“ schließt dieses Fenster und lässt redcolumn so installiert, wie es ist."
  LangString hostingStillRunning 1036 "redcolumn héberge encore sur cet ordinateur : sa base de données ne s’est pas arrêtée.$\r$\n$\r$\nOuvrez redcolumn, choisissez « Stop hosting », puis « Recommencer ». Si redcolumn ne s’ouvre pas, redémarrez l’ordinateur.$\r$\n$\r$\n« Annuler » ferme cette fenêtre et laisse redcolumn installé tel quel."

  !ifdef BUILD_UNINSTALLER
    !insertmacro hostingFunction "un."
    !insertmacro hostingForgetFunction
  !else
    !insertmacro hostingFunction ""
  !endif
!macroend

; The check every setup and uninstaller makes before closing the app, with the request before it.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    Call un.stopHostingFirst
  !else
    Call stopHostingFirst
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

; A setup that was elevated for "everyone" runs as a second copy, which electron-builder gives no
; check of its own before the old version is removed. This page, never shown, is where it asks.
!macro customPageAfterChangeDir
  Page custom stopHostingPage
  Function stopHostingPage
    ${If} ${UAC_IsInnerInstance}
      Call stopHostingFirst
    ${EndIf}
    Abort
  FunctionEnd
!macroend
