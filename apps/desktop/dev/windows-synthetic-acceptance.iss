; Unsigned CI test fixture, never a production or distributable package.
[Setup]
AppId=SymindSyntheticAcceptanceCI
AppName=Symind Synthetic Acceptance
AppVersion={#AcceptanceVersion}
DefaultDirName={#AcceptanceDir}
OutputBaseFilename=symind-synthetic-acceptance-{#AcceptanceVersion}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes
DisableDirPage=yes
UsePreviousAppDir=no
CloseApplications=no
RestartApplications=no
Compression=lzma2/fast
SolidCompression=yes

[Files]
Source: "{#RuntimeDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
