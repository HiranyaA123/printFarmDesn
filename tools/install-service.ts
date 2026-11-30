// Makes the supervisor (npm start) start when the mini PC boots, and restart if it
// ever stops. Run it once on the mini PC, from the print-farm folder.
//
//   Windows:  npx tsx tools/install-service.ts            (run as Administrator)
//             npx tsx tools/install-service.ts --remove
//   Linux:    npx tsx tools/install-service.ts --print > print-farm.service
//             sudo cp print-farm.service /etc/systemd/system/
//             sudo systemctl enable --now print-farm
//
// Windows uses Task Scheduler: a task that runs at startup as the current user
// (it asks for the password, so it runs without anyone logging in), restarts every
// minute if it stops, and has no time limit. Linux uses a systemd unit.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const TASK_NAME = 'DESN1000 Print Farm';

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Task Scheduler definition: at startup, restart on failure, never time out. */
export function windowsTaskXml(root: string, node: string, user: string): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>DESN1000 print farm: website, farm and arm (tools/supervisor.ts)</Description></RegistrationInfo>
  <Triggers>
    <BootTrigger><Enabled>true</Enabled><Delay>PT30S</Delay></BootTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>Password</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(node)}</Command>
      <Arguments>--import tsx tools/supervisor.ts</Arguments>
      <WorkingDirectory>${xmlEscape(root)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

export function systemdUnit(root: string, node: string, user: string): string {
  return `[Unit]
Description=DESN1000 print farm (website, farm and arm)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${root}
ExecStart=${node} --import tsx tools/supervisor.ts
Restart=always
RestartSec=10
KillSignal=SIGINT
TimeoutStopSec=30
# The arm's servo adapter and camera need these groups on most distributions.
SupplementaryGroups=dialout video

[Install]
WantedBy=multi-user.target
`;
}

if (process.argv[1]?.endsWith('install-service.ts')) {
  const { values } = parseArgs({
    options: {
      remove: { type: 'boolean', default: false },
      print: { type: 'boolean', default: false },
    },
  });
  const root = process.cwd();
  const user = os.userInfo().username;
  if (process.platform !== 'win32' || values.print) {
    process.stdout.write(systemdUnit(root, process.execPath, user));
  } else if (values.remove) {
    execFileSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { stdio: 'inherit' });
  } else {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'print-farm-task-'));
    const file = path.join(dir, 'task.xml');
    try {
      // Task Scheduler wants UTF-16 with a byte-order mark.
      writeFileSync(file, '﻿' + windowsTaskXml(root, process.execPath, user), 'utf16le');
      console.log(
        `Creating the "${TASK_NAME}" task. Windows asks for ${user}'s password so it can run at startup without anyone signed in.`
      );
      execFileSync(
        'schtasks',
        ['/Create', '/TN', TASK_NAME, '/XML', file, '/RU', user, '/RP', '*', '/F'],
        {
          stdio: 'inherit',
        }
      );
      console.log(
        'Done. It starts at the next boot; start it now with: schtasks /Run /TN "DESN1000 Print Farm"'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
