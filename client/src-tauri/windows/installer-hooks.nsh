; Cosyee 的 NSIS 安装器钩子（tauri.conf.json 的 bundle.windows.nsis.installerHooks）。
; 远程管理守护进程和客户端是同一个 exe：覆盖安装和卸载之前先让它正常退出。
; 钩子插在模板的「程序是否在运行」检查之前。守护进程正忙（拒绝退出）时，由那项检查处理。

; 测试时可以换成别的键
!ifndef COSYEE_RUN_KEY
  !define COSYEE_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!endif
!define COSYEE_RUN_VALUE "CosyeeDaemon"

; 只有带远程管理的版本才会写自启值。旧版本不认识 --daemon-stop，调用它会打开界面并一直等着，
; 所以没有这个值就不调用；超时是第二道保险。
!macro COSYEE_STOP_DAEMON
  Push $0
  ReadRegStr $0 HKCU "${COSYEE_RUN_KEY}" "${COSYEE_RUN_VALUE}"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    nsExec::Exec /TIMEOUT=30000 '"$INSTDIR\${MAINBINARYNAME}.exe" --daemon-stop'
    Pop $0
  ${EndIf}
  ClearErrors
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro COSYEE_STOP_DAEMON
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro COSYEE_STOP_DAEMON
!macroend

; 卸载完成后删掉开机自启。升级过程中的卸载（/UPDATE）保留
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "${COSYEE_RUN_KEY}" "${COSYEE_RUN_VALUE}"
  ${EndIf}
!macroend
