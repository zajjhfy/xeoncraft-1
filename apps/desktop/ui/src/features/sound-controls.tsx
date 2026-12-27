import { Play, RotateCcw, Upload } from "lucide-react";
import { useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { CUSTOM_SOUND_ACCEPT } from "./custom-sounds";
import { hasCustomSounds, isDefaultSoundVolumes, SOUND_EFFECT_CATEGORIES } from "./sound-effects";
import type { SoundEffect, SoundEffects } from "./sound-effects";

export function SoundControls({ sounds }: { sounds: SoundEffects }) {
  const {
    volumes, outputVolume, storageError, customSounds, customSoundError, busyEffect,
  } = useSyncExternalStore(sounds.subscribe, sounds.getSettings);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingEffectRef = useRef<SoundEffect | null>(null);
  const canResetVolumes = !isDefaultSoundVolumes(volumes);
  const canResetCustom = hasCustomSounds(customSounds);
  const busy = busyEffect !== null;

  return (
    <div className="settings-sounds">
      <input
        ref={fileInputRef}
        type="file"
        accept={CUSTOM_SOUND_ACCEPT}
        hidden
        onChange={(event) => {
          const effect = pendingEffectRef.current;
          pendingEffectRef.current = null;
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (effect && file) {
            void sounds.setCustomSound(effect, file);
          }
        }}
      />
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
                const custom = customSounds[effect];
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
                      {custom && (
                        <span className="sound-custom-name" title={custom.name}>
                          {custom.name}
                        </span>
                      )}
                    </label>
                    <div className="sound-row-actions">
                      <button
                        type="button"
                        className="sound-preview"
                        aria-label={`Прослушать «${label}»`}
                        title="Прослушать"
                        disabled={muted || busy}
                        onClick={() => { void sounds.preview(effect); }}
                      >
                        <Play size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="sound-action"
                        aria-label={custom ? `Заменить звук «${label}»` : `Выбрать свой звук для «${label}»`}
                        title={custom ? "Заменить звук" : "Выбрать свой звук"}
                        data-custom={custom ? "true" : undefined}
                        disabled={busy}
                        onClick={() => {
                          pendingEffectRef.current = effect;
                          sounds.clearCustomSoundError();
                          fileInputRef.current?.click();
                        }}
                      >
                        <Upload size={13} aria-hidden="true" />
                      </button>
                      {custom && (
                        <button
                          type="button"
                          className="sound-action"
                          aria-label={`Вернуть стандартный звук «${label}»`}
                          title="Вернуть стандартный звук"
                          disabled={busy}
                          onClick={() => { void sounds.resetCustomSound(effect); }}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
      {(canResetCustom || canResetVolumes) && (
        <div className="sound-reset-row">
          {canResetCustom && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => { void sounds.resetAllCustomSounds(); }}
            >
              <RotateCcw size={14} aria-hidden="true" />Сбросить свои звуки
            </Button>
          )}
          {canResetVolumes && (
            <Button variant="ghost" onClick={sounds.resetVolumes}>
              <RotateCcw size={14} aria-hidden="true" />Сбросить громкость
            </Button>
          )}
        </div>
      )}
      {customSoundError && <p className="error" role="alert">{customSoundError}</p>}
      {storageError && <p className="error" role="alert">Не удалось сохранить громкость звуков.</p>}
    </div>
  );
}
