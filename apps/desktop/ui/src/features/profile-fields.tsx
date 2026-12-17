import { Paperclip } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { AVATAR_SIZE, MAX_BIO_LENGTH, MAX_DISPLAY_NAME_LENGTH, MAX_STATUS_LENGTH } from "../generated/protocol";
import type { UpdateProfileRequest, User } from "../generated/protocol";
import { ServerAvatar } from "./server-avatar";

type Props = {
  disabled: boolean;
  value: UpdateProfileRequest;
  onChange: (value: UpdateProfileRequest) => void;
  onPending: (pending: boolean) => void;
  nickname: string;
  user?: User;
};

const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const maxSourceBytes = 10 * 1024 * 1024;
const dimensions = `${AVATAR_SIZE} × ${AVATAR_SIZE}`;

function limitText(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join("");
}

async function encodeAvatar(file: File): Promise<string> {
  if (!imageTypes.includes(file.type) || file.size > maxSourceBytes) {
    throw new Error("Выберите PNG, JPEG или WebP размером до 10 МБ.");
  }
  const image = await createImageBitmap(file).catch(() => {
    throw new Error("Не удалось открыть выбранное изображение.");
  });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = AVATAR_SIZE;
  try {
    if (image.width !== AVATAR_SIZE || image.height !== AVATAR_SIZE) {
      throw new Error(`Размер изображения должен быть ${dimensions} пикселей.`);
    }
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Не удалось подготовить изображение.");
    context.drawImage(image, 0, 0);
    return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
  } finally {
    image.close();
  }
}

export function ProfileFields({ disabled, value, onChange, onPending, nickname, user }: Props) {
  const [avatarError, setAvatarError] = useState("");
  const preview = useRef<HTMLImageElement>(null);
  const png = value.avatar?.action === "replace" ? value.avatar.png : undefined;
  useEffect(() => {
    if (!png || !preview.current) return;
    const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [png]);

  async function choose(file: File) {
    setAvatarError("");
    onPending(true);
    try {
      const png = await encodeAvatar(file);
      onChange({ ...value, avatar: { action: "replace", png } });
    } catch (failure) {
      setAvatarError(failure instanceof Error ? failure.message : "Не удалось подготовить аватар.");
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
              <span className="field-hint">PNG, JPEG или WebP · {dimensions} пикселей</span>
            </span>
            <Paperclip size={18} aria-hidden="true" />
          </>
        ) : <>Аватар <span className="field-hint">Необязательно · {dimensions} пикселей</span></>}
        <input
          className={user ? "sr-only" : undefined}
          type="file" accept={imageTypes.join(",")} disabled={disabled}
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
      {value.avatar?.action === "remove" && <p role="status">Аватар будет удалён</p>}
      {(value.avatar || user?.avatar_id) && (
        <Button
          className="justify-self-start" variant="ghost" disabled={disabled}
          onClick={() => {
            setAvatarError("");
            onChange({ ...value, avatar: value.avatar ? undefined : { action: "remove" } });
          }}
        >{value.avatar ? "Отменить изменение аватара" : "Удалить аватар"}</Button>
      )}
      {avatarError && <p className="error" role="alert">{avatarError}</p>}
    </div>
  );

  return (
    <>
      {user && avatar}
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
      {!user && avatar}
    </>
  );
}
