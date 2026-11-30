// Print settings on the upload page. The choices come from the lab's limits
// (GET /api/print-options); the server checks them again.
import type {
  InfillPattern,
  PrintSettings,
  StudentSettingsLimits,
  SupportChoice,
} from '@print-farm/shared/print-settings';
import { Field } from '../common.tsx';

export interface PrintOptions {
  limits: StudentSettingsLimits;
  uploadLimitMb: number;
  infillPatterns: Record<InfillPattern, string>;
  supports: Record<SupportChoice, string>;
}

const range = (min: number, max: number, step = 1) =>
  Array.from({ length: Math.floor((max - min) / step) + 1 }, (_, i) => min + i * step);

export function SettingsPicker({
  options,
  value,
  onChange,
}: {
  options: PrintOptions;
  value: PrintSettings;
  onChange: (s: PrintSettings) => void;
}) {
  const { limits } = options;
  const set = <K extends keyof PrintSettings>(key: K, v: PrintSettings[K]) =>
    onChange({ ...value, [key]: v });
  const changed = JSON.stringify(value) !== JSON.stringify(limits.defaults);
  return (
    <fieldset className="settings">
      <legend>Print settings</legend>
      <p className="field-hint">
        These start at the lab’s recommended settings. Change them if your part needs it; the farm
        reports the print time and plastic for your choices.
      </p>
      <div className="settings-grid">
        <Field label="Layer height" hint="Thinner = finer detail, but slower.">
          <select
            value={value.layerHeightMm}
            onChange={(e) => set('layerHeightMm', Number(e.target.value))}
          >
            {limits.layerHeightsMm.map((h) => (
              <option key={h} value={h}>
                {h} mm{h === limits.defaults.layerHeightMm ? ' (recommended)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Walls" hint="More walls = stronger outside.">
          <select
            value={value.wallLoops}
            onChange={(e) => set('wallLoops', Number(e.target.value))}
          >
            {range(limits.wallLoops.min, limits.wallLoops.max).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label={`Infill: ${value.infillPercent}%`}
          hint="How solid the inside is. More = stronger and heavier."
        >
          <input
            type="range"
            min={limits.infillPercent.min}
            max={limits.infillPercent.max}
            step={limits.infillPercent.step}
            value={value.infillPercent}
            onChange={(e) => set('infillPercent', Number(e.target.value))}
          />
        </Field>
        <Field label="Infill pattern">
          <select
            value={value.infillPattern}
            onChange={(e) => set('infillPattern', e.target.value as InfillPattern)}
          >
            {limits.infillPatterns.map((p) => (
              <option key={p} value={p}>
                {options.infillPatterns[p]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Top layers" hint="Solid layers on top.">
          <select
            value={value.topLayers}
            onChange={(e) => set('topLayers', Number(e.target.value))}
          >
            {range(limits.topLayers.min, limits.topLayers.max).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Bottom layers" hint="Solid layers underneath.">
          <select
            value={value.bottomLayers}
            onChange={(e) => set('bottomLayers', Number(e.target.value))}
          >
            {range(limits.bottomLayers.min, limits.bottomLayers.max).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Supports" hint="Needed under overhangs steeper than about 45°.">
          <select
            value={value.supports}
            onChange={(e) => set('supports', e.target.value as SupportChoice)}
          >
            {limits.supports.map((s) => (
              <option key={s} value={s}>
                {options.supports[s]}
              </option>
            ))}
          </select>
        </Field>
        {limits.ironingAllowed && (
          <label className="check">
            <input
              type="checkbox"
              checked={value.ironing}
              onChange={(e) => set('ironing', e.target.checked)}
            />
            <span>Ironing (smoother flat top, slower)</span>
          </label>
        )}
      </div>
      {changed && (
        <button type="button" className="small-button" onClick={() => onChange(limits.defaults)}>
          Back to recommended settings
        </button>
      )}
    </fieldset>
  );
}
