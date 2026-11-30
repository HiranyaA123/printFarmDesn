// Lab slicer profiles from a project saved in the OrcaSlicer app.
//
// OrcaSlicer 2.5.2 (Store build and official installer alike) keeps Bambu's system presets in a
// packed file the command line can't read, so profiles that "inherit" a Bambu preset
// fail to load. Every .3mf saved by OrcaSlicer contains Metadata/project_settings.config:
// the complete, flattened settings for the printer, process and filament in use.
// The command line accepts that whole set as one settings file (checked on 2.5.2:
// process and filament keys in it are applied), so we store it as machine.json and
// keep small process/filament files only to record where the settings came from.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';

const settingsSchema = z.looseObject({
  printer_settings_id: z.string().optional(),
  print_settings_id: z.string().optional(),
  filament_settings_id: z.union([z.string(), z.array(z.string())]).optional(),
  printer_model: z.string().optional(),
  layer_height: z.string().optional(),
  machine_end_gcode: z.string().optional(),
  filament_type: z.array(z.string()).optional(),
});

export interface ImportedProfiles {
  printer: string;
  process: string;
  filament: string;
  printerModel: string;
  filamentType: string;
  layerHeight: string;
  warnings: string[];
}

export async function importProfiles(
  projectBytes: Uint8Array,
  outDir: string,
  sourceName: string
): Promise<ImportedProfiles> {
  const zip = await JSZip.loadAsync(projectBytes);
  const file = zip.file('Metadata/project_settings.config');
  if (!file)
    throw new Error(
      'This file has no Metadata/project_settings.config. Save a project (.3mf) from OrcaSlicer and try again.'
    );
  const settings = settingsSchema.parse(JSON.parse(await file.async('string')));
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? 'unknown';
  const info: ImportedProfiles = {
    printer: settings.printer_settings_id || 'unknown',
    process: settings.print_settings_id || 'unknown',
    filament: first(settings.filament_settings_id),
    printerModel: settings.printer_model || 'unknown',
    filamentType: first(settings.filament_type),
    layerHeight: settings.layer_height ?? 'unknown',
    warnings: [],
  };
  if (!/P1S/i.test(info.printerModel) && !/P1S/i.test(info.printer))
    info.warnings.push(`The printer is "${info.printerModel}", not a P1S.`);
  if (info.filamentType !== 'PLA')
    info.warnings.push(`The filament type is "${info.filamentType}", not PLA.`);
  if (!settings.machine_end_gcode?.trim())
    info.warnings.push('The machine end G-code is empty; the lab needs the bed-park end G-code.');

  const source = {
    sourceFile: sourceName,
    importedAt: new Date().toISOString(),
    ...info,
    warnings: undefined,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(
    path.join(outDir, 'machine.json'),
    JSON.stringify(
      {
        ...settings,
        type: 'machine',
        name: `DESN1000 lab (${info.printer})`,
        from: 'User',
        inherits: '',
      },
      null,
      2
    )
  );
  await writeFile(
    path.join(outDir, 'process.json'),
    JSON.stringify(
      {
        type: 'process',
        name: `DESN1000 lab (${info.process})`,
        from: 'User',
        inherits: '',
        desn1000_note: 'All settings are in machine.json (flattened project settings).',
        desn1000_source: source,
      },
      null,
      2
    )
  );
  await writeFile(
    path.join(outDir, 'filament.json'),
    JSON.stringify(
      {
        type: 'filament',
        name: `DESN1000 lab (${info.filament})`,
        from: 'User',
        inherits: '',
        desn1000_note: 'All settings are in machine.json (flattened project settings).',
        desn1000_source: source,
      },
      null,
      2
    )
  );
  return info;
}
