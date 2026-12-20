/**
 * Crystal-clear minimal ambient canvas behind `.rx-shell`:
 * - Clean high-key gallery backdrop without muddy multiply haze or heavy WebGL fog,
 *   keeping content panels and ClearType text razor-sharp while true floating overlays
 *   and LeiBox optical lenses carry the Liquid Glass refraction.
 */
export function LiquidAmbientBackdrop({
  fluted: _fluted = false,
}: {
  fluted?: boolean;
}) {
  return (
    <div className="rx-liquid-backdrop" aria-hidden="true">
      <div className="rx-liquid-orb rx-liquid-orb--a" />
      <div className="rx-liquid-orb rx-liquid-orb--b" />
    </div>
  );
}
