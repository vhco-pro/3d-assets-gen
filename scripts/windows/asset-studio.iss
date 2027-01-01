; Inno Setup 6 script for Asset Studio (per-user Windows installer, no admin privileges required).
#ifndef AppVersion
  #define AppVersion "dev"
#endif

[Setup]
AppId={{8F6E6D61-3C4A-4A9F-A7F4-5A7D1E7C9B42}
AppName=Asset Studio
AppVersion={#AppVersion}
AppVerName=Asset Studio {#AppVersion}
AppPublisher=VH & Co BV
AppPublisherURL=https://github.com/vhco-pro/3d-assets-gen
AppSupportURL=https://github.com/vhco-pro/3d-assets-gen/issues
DefaultDirName={autopf}\AssetStudio
DefaultGroupName=Asset Studio
AllowNoIcons=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\..\dist
OutputBaseFilename=AssetStudio-{#AppVersion}-Setup
SetupIconFile=..\..\dist\asset-studio.ico
UninstallDisplayIcon={app}\asset-studio.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "dutch"; MessagesFile: "compiler:Languages\Dutch.isl"

[CustomMessages]
english.AutoStartTask=Start Asset Studio automatically when signing in (self-healing background service)
dutch.AutoStartTask=Asset Studio automatisch starten bij aanmelden (achtergrondservice met watchdog)

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "autostart"; Description: "{cm:AutoStartTask}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\..\dist\asset-studio.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\dist\asset-studio.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "service.ps1"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Asset Studio"; Filename: "{app}\asset-studio.exe"; IconFilename: "{app}\asset-studio.ico"
Name: "{group}\Asset Studio Service Status"; Filename: "powershell.exe"; Parameters: "-NoExit -ExecutionPolicy Bypass -File ""{app}\service.ps1"" -Action status"; IconFilename: "{app}\asset-studio.ico"
Name: "{group}\Asset Studio Config Folder"; Filename: "{localappdata}\AssetStudio"
Name: "{group}\{cm:UninstallProgram,Asset Studio}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Asset Studio"; Filename: "{app}\asset-studio.exe"; IconFilename: "{app}\asset-studio.ico"; Tasks: desktopicon

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""{app}\service.ps1"" -Action install -RegisterOnly -Quiet"; Flags: runhidden waituntilterminated; Tasks: autostart
Filename: "{app}\asset-studio.exe"; Description: "{cm:LaunchProgram,Asset Studio}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""{app}\service.ps1"" -Action uninstall -Quiet"; Flags: runhidden waituntilterminated; RunOnceId: "UninstallAssetStudioService"
