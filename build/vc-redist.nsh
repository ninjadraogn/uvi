# У 32-битного NSIS путь System32 ведёт к x86. Через Sysnative проверяем
# реальные зависимости onnxruntime_binding.node и onnxruntime.dll для Windows.
# В обоих бинарниках onnxruntime-node 1.23.2 версия компоновщика MSVC 14.40.
!macro uviCheckDll name missing
  ClearErrors
  GetDLLVersion "$WINDIR\Sysnative\${name}" $R0 $R1
  IfErrors ${missing}
  # Старшие 32 бита версии содержат major и minor (14 и 40).
  IntCmp $R0 0x000E0028 0 ${missing} 0
!macroend

!macro uviCheckRuntime missing
  !insertmacro uviCheckDll msvcp140.dll ${missing}
  !insertmacro uviCheckDll msvcp140_1.dll ${missing}
  !insertmacro uviCheckDll vcruntime140.dll ${missing}
  !insertmacro uviCheckDll vcruntime140_1.dll ${missing}
!macroend

# В installSection.nsh этот хук идёт после показа окна Uvi и до удаления
# старой версии. При наличии хука electron-builder пропускает подключение
# getProcessInfo и штатную проверку процессов, поэтому сохраняем оба шага.
!ifndef BUILD_UNINSTALLER
  !include "getProcessInfo.nsh"
  Var pid

  # К этому моменту electron-builder уже подключил языки установщика.
  !macro customHeader
    !include "vc-redist-i18n.nsh"
  !macroend

  !macro customCheckAppRunning
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
    !insertmacro uviEnsureRuntime
  !macroend
!endif

# Меняем ту же подпись SpiderBanner, что и installSection.nsh в electron-builder.
# В тихом режиме окно Uvi не создаётся.
!macro uviInstallStatus text
  !ifdef ONE_CLICK
    ${IfNot} ${Silent}
      FindWindow $R2 "#32770" "" $HWNDPARENT
      FindWindow $R2 "#32770" "" $HWNDPARENT $R2
      GetDlgItem $R2 $R2 1000
      ${If} $R2 != 0
        SendMessage $R2 ${WM_SETTEXT} 0 "STR:${text}"
      ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro uviEnsureRuntime
  !ifdef APP_64 | APP_ARM64
    !insertmacro uviCheckRuntime uviInstallRuntime
    Goto uviRuntimeReady

    uviInstallRuntime:
    !insertmacro uviInstallStatus "$(uviInstallingVc)"
    SetOutPath "$PLUGINSDIR"
    File "${BUILD_RESOURCES_DIR}\VC_redist.x64.exe"
    ClearErrors
    ExecWait '"$PLUGINSDIR\VC_redist.x64.exe" /install /quiet /norestart' $0
    ${If} ${Errors}
      StrCpy $0 1603
    ${ElseIf} $0 == 3010
      SetRebootFlag true
    ${EndIf}

    # При наличии более свежего пакета Microsoft может вернуть ненулевой
    # код. Продолжаем только если все нужные библиотеки стали доступны.
    !insertmacro uviCheckRuntime uviRuntimeMissing
    !insertmacro uviInstallStatus "$(installing)"
    Goto uviRuntimeReady

    uviRuntimeMissing:
    ${If} $0 == 0
      StrCpy $0 126
    ${EndIf}
    # Windows локализует описание ошибки. Из HRESULT берём код Win32.
    IntOp $1 $0 & 0xFFFF
    System::Call 'kernel32::FormatMessageW(i 0x1200, p 0, i r1, i 0, w .r2, i ${NSIS_MAX_STRLEN}, p 0)'
    MessageBox MB_OK|MB_ICONSTOP "Microsoft Visual C++ v14 Redistributable (x64) ($0)$\r$\n$2$\r$\nhttps://aka.ms/vc14/vc_redist.x64.exe" /SD IDOK
    SetErrorLevel $0
    Quit

    uviRuntimeReady:
  !endif
!macroend
