import { Paperclip, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { showToast } from "../components/ui/toast";
import {
  MAX_BIO_LENGTH, MAX_DISPLAY_NAME_LENGTH, MAX_STATUS_LENGTH, MIN_AVATAR_DIMENSION,
} from "../generated/protocol";
import type { UpdateProfileRequest, User } from "../generated/protocol";
import { AVATAR_ACCEPTED_TYPES, releaseAvatarSource, validateAvatarFile } from "./avatar-crop";
import type { ValidatedAvatarSource } from "./avatar-crop";
import { AvatarCropDialog } from "./avatar-crop-dialog";
import { ServerAvatar } from "./server-avatar";

type Props = {
  disabled: boolean;
  value: UpdateProfileRequest;
  onChange: (value: UpdateProfileRequest) => void;
  onPending: (pending: boolean) => void;
  nickname: string;
  user?: User;
  textOnly?: boolean;
};

const minDimensions = `${MIN_AVATAR_DIMENSION} × ${MIN_AVATAR_DIMENSION}`;

function limitText(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join("");
}

export function ProfileFields({ disabled, value, onChange, onPending, nickname, user, textOnly }: Props) {
  const [cropSource, setCropSource] = useState<ValidatedAvatarSource | null>(null);
  const [confirmRemoveAvatar, setConfirmRemoveAvatar] = useState(false);
  const cropSourceRef = useRef<ValidatedAvatarSource | null>(null);
  const preview = useRef<HTMLImageElement>(null);
  const png = value.avatar?.action === "replace" ? value.avatar.png : undefined;

  useEffect(() => {
    cropSourceRef.current = cropSource;
  }, [cropSource]);

  useEffect(() => () => {
    if (cropSourceRef.current) {
      releaseAvatarSource(cropSourceRef.current);
      cropSourceRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!png || !preview.current) return;
    const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [png]);

  function closeCropper() {
    setCropSource((current) => {
      if (current) releaseAvatarSource(current);
      return null;
    });
  }

  async function choose(file: File) {
    onPending(true);
    try {
      const validated = await validateAvatarFile(file);
      setCropSource((previous) => {
        if (previous) releaseAvatarSource(previous);
        return validated;
      });
    } catch (failure) {
      showToast(
        failure instanceof Error ? failure.message : "Не удалось открыть выбранное изображение.",
        { variant: "error" },
      );
    } finally {
      onPending(false);
    }
  }

  const avatar = (
    <div className={user ? "avatar-field settings-avatar-field" : "avatar-field"}>
      <label className={user ? "settings-avatar" : "field"}>
        {user ? (
          <>
            {png ? <img ref={preview} width={48} height={48} alt="" /> : <ServerAvatar user={{
              ...user, avatar_id: value.avatar?.action === "remove" ? undefined : user.avatar_id,
            }} />}
            <span>
              <strong>Аватарка профиля</strong>
              <span className="field-hint">PNG, JPEG или WebP · до 8 МБ, от {minDimensions}</span>
            </span>
            <Paperclip size={18} aria-hidden="true" />
          </>
        ) : <>Аватар <span className="field-hint">Необязательно · PNG, JPEG или WebP, от {minDimensions}, до 8 МБ</span></>}
        <input
          className={user ? "sr-only" : undefined}
          type="file" accept={AVATAR_ACCEPTED_TYPES.join(",")} disabled={disabled}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void choose(file);
          }}
        />
      </label>
      {png && !user && (
        <div className="avatar-preview">
          <img ref={preview} width={44} height={44} alt="" />
          <p role="status">Изображение выбрано</p>
        </div>
      )}
      {value.avatar?.action === "remove" && <p role="status">Аватар удалён</p>}
      {(value.avatar || user?.avatar_id) && (
        <div className="avatar-actions">
          {value.avatar && (
            <Button
              variant="ghost" disabled={disabled}
              onClick={() => {
                setConfirmRemoveAvatar(false);
                onChange({ ...value, avatar: undefined });
              }}
            >
              {value.avatar.action === "remove" ? (
                <><RotateCcw size={14} aria-hidden="true" />Отменить удаление</>
              ) : "Отменить изменение аватара"}
            </Button>
          )}
          {user?.avatar_id && value.avatar?.action !== "remove" && !confirmRemoveAvatar && (
            <Button
              variant="ghost" className="channel-delete-trigger" disabled={disabled}
              onClick={() => setConfirmRemoveAvatar(true)}
            >
              <Trash2 size={14} aria-hidden="true" />Удалить аватар
            </Button>
          )}
          {user?.avatar_id && value.avatar?.action !== "remove" && confirmRemoveAvatar && (
            <div className="channel-delete-confirm avatar-delete-confirm">
              <p>Удалить текущий аватар? Изменение применится после сохранения профиля.</p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="ghost" disabled={disabled} onClick={() => setConfirmRemoveAvatar(false)}>
                  Отмена
                </Button>
                <Button
                  variant="ghost" className="channel-delete-button" disabled={disabled}
                  onClick={() => {
                    setConfirmRemoveAvatar(false);
                    onChange({ ...value, avatar: { action: "remove" } });
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />Удалить
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {cropSource && (
        <AvatarCropDialog
          source={cropSource}
          onCancel={closeCropper}
          onApply={(croppedPng) => {
            setConfirmRemoveAvatar(false);
            onChange({ ...value, avatar: { action: "replace", png: croppedPng } });
            closeCropper();
          }}
        />
      )}
    </div>
  );

  return (
    <>
      {user && !textOnly && avatar}
      <label className="field">
        {user ? "Отображаемое имя" : "Псевдоним"}
        <input
          autoComplete="nickname" value={value.display_name ?? ""}
          placeholder={nickname || "По умолчанию совпадает с ником"}
          onChange={(event) => onChange({ ...value, display_name: limitText(event.target.value, MAX_DISPLAY_NAME_LENGTH) })}
          disabled={disabled}
        />
        {user && <span className="field-hint">Видно в чате и списке участников</span>}
      </label>
      <label className="field">
        Статус
        <input
          value={value.status ?? ""} disabled={disabled}
          onChange={(event) => onChange({ ...value, status: limitText(event.target.value, MAX_STATUS_LENGTH) })}
        />
      </label>
      <label className="field">
        Описание профиля
        <textarea
          rows={3} value={value.bio ?? ""} disabled={disabled}
          onChange={(event) => onChange({ ...value, bio: limitText(event.target.value, MAX_BIO_LENGTH) })}
        />
      </label>
      {!user && !textOnly && avatar}
    </>
  );
}
