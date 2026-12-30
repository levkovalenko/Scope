[Setup]
AppId=levkovalenko.Scope
AppName=Scope
AppVersion={#Version}
AppPublisher=Scope
AppPublisherURL=https://github.com/levkovalenko/Scope
AppUpdatesURL=https://github.com/levkovalenko/Scope/releases
DefaultDirName={localappdata}\Programs\Scope
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\scope-map.exe
OutputBaseFilename=Scope-{#Version}-Setup
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
Source: "{#Payload}\Scope\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Payload}\MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{userprograms}\Scope"; Filename: "{app}\scope-map.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\Scope"; Filename: "{app}\scope-map.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\scope-map.exe"; Description: "{cm:LaunchProgram,Scope}"; Flags: nowait postinstall skipifsilent

[CustomMessages]
ru.EdgeMissing=Для окна Scope требуется Microsoft Edge WebView2. Подключитесь к интернету и повторите установку.
en.EdgeMissing=Scope needs Microsoft Edge WebView2. Connect to the internet and retry setup.

[Code]
function HasRuntime: Boolean;
var
  V: String;
  Key: String;
begin
  Key := 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  Result := (RegQueryStringValue(HKLM32, Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0')) or
            (RegQueryStringValue(HKCU, Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  if HasRuntime then Exit;
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install',
              '', SW_HIDE, ewWaitUntilTerminated, Code) or not HasRuntime then
    Result := CustomMessage('EdgeMissing');
end;
