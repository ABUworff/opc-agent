; Relay 卸载钩子：只清理可再生的内置运行时，不删会话/记忆/证据
!macro customUnInstall
  RMDir /r "$APPDATA\Relay\runtime"
!macroend
