; Phoobarium NSIS hooks. Predecessor product names are Foobaka and Foobaka Next.
; Disposable smoke directories must never become the next installer's default path.

Var PredecessorUninstKey
Var PredecessorInstallDir

Function PhoobariumDirIsSmoke
  ; $7 = candidate path. Sets $0 to 1 when the path is a disposable smoke dir.
  StrCpy $0 0
  ${StrLoc} $0 $7 "Phoobarium-Nsis-Smoke-" ">"
  ${If} $0 != ""
    StrCpy $0 1
  ${Else}
    StrCpy $0 0
  ${EndIf}
FunctionEnd

Function TryLivePhoobariumDir
  ; $7 = candidate path. Sets $8 to 1 and $INSTDIR when the directory is a live install.
  StrCpy $8 0
  ${If} $7 == ""
    Return
  ${EndIf}
  Call PhoobariumDirIsSmoke
  ${If} $0 = 1
    Return
  ${EndIf}
  ${If} ${FileExists} "$7\${MAINBINARYNAME}.exe"
  ${OrIf} ${FileExists} "$7\uninstall.exe"
    StrCpy $INSTDIR $7
    StrCpy $8 1
  ${EndIf}
FunctionEnd

Function TryParentPhoobariumDir
  ; $7 = candidate path. Sets $8 to 1 and $INSTDIR to <parent>\Phoobarium when the parent exists.
  StrCpy $8 0
  ${If} $7 == ""
    Return
  ${EndIf}
  Call PhoobariumDirIsSmoke
  ${If} $0 = 1
    Return
  ${EndIf}
  Push $9
  ${GetParent} $7 $9
  ${If} $9 != ""
    ${If} ${FileExists} "$9\*.*"
      StrCpy $INSTDIR "$9\${PRODUCTNAME}"
      StrCpy $8 1
    ${EndIf}
  ${EndIf}
  Pop $9
FunctionEnd

Function ResolvePhoobariumInstallDir
  Push $0
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8

  ReadRegStr $4 SHCTX "${MANUKEY}\${PRODUCTNAME}" ""
  ReadRegStr $5 SHCTX "${MANUKEY}\Foobaka Next" ""
  ReadRegStr $6 SHCTX "${MANUKEY}\Foobaka" ""

  StrCpy $7 $4
  Call TryLivePhoobariumDir
  ${If} $8 = 1
    Goto resolve_done
  ${EndIf}

  StrCpy $7 $5
  Call TryLivePhoobariumDir
  ${If} $8 = 1
    Goto resolve_done
  ${EndIf}

  StrCpy $7 $6
  Call TryLivePhoobariumDir
  ${If} $8 = 1
    Goto resolve_done
  ${EndIf}

  StrCpy $7 $4
  Call TryParentPhoobariumDir
  ${If} $8 = 1
    Goto resolve_done
  ${EndIf}

  StrCpy $7 $5
  Call TryParentPhoobariumDir
  ${If} $8 = 1
    Goto resolve_done
  ${EndIf}

  StrCpy $7 $6
  Call TryParentPhoobariumDir

  resolve_done:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $0
FunctionEnd

Function TryUninstProduct
  ; $9 = product name used for both ARP and Software\${MANUFACTURER}\<name>.
  StrCpy $R1 ""
  ReadRegStr $R1 SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\$9" "UninstallString"
  ${If} $R1 == ""
    Return
  ${EndIf}

  ReadRegStr $PredecessorInstallDir SHCTX "${MANUKEY}\$9" ""
  ${If} $PredecessorInstallDir == ""
    ReadRegStr $PredecessorInstallDir SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\$9" "InstallLocation"
  ${EndIf}

  ${If} $PredecessorInstallDir != ""
    ${IfNot} ${FileExists} "$PredecessorInstallDir\uninstall.exe"
    ${AndIfNot} ${FileExists} "$PredecessorInstallDir\${MAINBINARYNAME}.exe"
      StrCpy $R1 ""
      StrCpy $PredecessorInstallDir ""
      Return
    ${EndIf}
  ${EndIf}

  StrCpy $PredecessorUninstKey "Software\Microsoft\Windows\CurrentVersion\Uninstall\$9"
FunctionEnd

Function DetectPhoobariumPredecessor
  StrCpy $PredecessorUninstKey ""
  StrCpy $PredecessorInstallDir ""
  StrCpy $R1 ""

  Push $9
  StrCpy $9 "${PRODUCTNAME}"
  Call TryUninstProduct
  ${If} $R1 == ""
    StrCpy $9 "Foobaka Next"
    Call TryUninstProduct
  ${EndIf}
  ${If} $R1 == ""
    StrCpy $9 "Foobaka"
    Call TryUninstProduct
  ${EndIf}
  Pop $9
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 SHCTX "${MANUKEY}\Foobaka Next" ""
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
    DeleteRegKey SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\Foobaka Next"
    Delete "$SMPROGRAMS\Foobaka Next.lnk"
    Delete "$DESKTOP\Foobaka Next.lnk"
  ${EndIf}
  ReadRegStr $0 SHCTX "${MANUKEY}\Foobaka" ""
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
    DeleteRegKey SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\Foobaka"
    Delete "$SMPROGRAMS\Foobaka.lnk"
    Delete "$DESKTOP\Foobaka.lnk"
  ${EndIf}
  Pop $0
!macroend
