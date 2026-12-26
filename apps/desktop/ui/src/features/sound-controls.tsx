import { Play, RotateCcw } from "lucide-react";
import { useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { isDefaultSoundVolumes, SOUND_EFFECT_CATEGORIES } from "./sound-effects";
import type { SoundEffects } from "./sound-effects";

export function SoundControls({ sounds }: { sounds: SoundEffects }) {
  const { volumes, outputVolume, storageError } = useSyncExternalStore(sounds.subscribe, sounds.getSettings);
  const canReset = !isDefaultSoundVolumes(volumes);

  return (
    <div className="settings-sounds">
      <label className="volume-control">
        <span>Общая громкость звуков</span>
        <output>{volumes.master}%</output>
        <input
          type="range"
          min={0}
          max={100}
          value={volumes.master}
          aria-label="Общая громкость звуков"
          onChange={(event) => sounds.setMasterVolume(event.currentTarget.valueAsNumber)}
        />
      </label>
      {outputVolume === 0 && (
        <p className="field-hint">
          Общая громкость звука в настройках «Голос» установлена на 0%.
        </p>
      )}
      <div className="sound-categories">
        {SOUND_EFFECT_CATEGORIES.map((category) => (
          <fieldset
            className="settings-options sound-category"
            key={category.id}
            aria-labelledby={`sound-category-${category.id}`}
          >
            <p id={`sound-category-${category.id}`} className="sound-category-title">
              {category.title}
            </p>
            <div className="sound-list">
              {category.items.map(({ effect, label }) => {
                const level = volumes.effects[effect];
                const muted = outputVolume === 0 || volumes.master === 0 || level === 0;
                return (
                  <div className="sound-list-row" key={effect}>
                    <label className="volume-control">
                      <span>{label}</span>
                      <output>{level}%</output>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={level}
                        aria-label={label}
                        onChange={(event) => sounds.setEffectVolume(effect, event.currentTarget.valueAsNumber)}
                      />
                    </label>
                    <button
                      type="button"
                      className="sound-preview"
                      aria-label={`Прослушать «${label}»`}
                      title="Прослушать"
                      disabled={muted}
                      onClick={() => { void sounds.preview(effect); }}
                    >
                      <Play size={13} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
      {canReset && (
        <div className="sound-reset-row">
          <Button variant="ghost" onClick={sounds.resetVolumes}>
            <RotateCcw size={14} aria-hidden="true" />Сбросить по умолчанию
          </Button>
        </div>
      )}
      {storageError && <p className="error" role="alert">Не удалось сохранить громкость звуков.</p>}
    </div>
  );
}
