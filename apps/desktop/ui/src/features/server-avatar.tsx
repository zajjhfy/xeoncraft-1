import { useEffect, useState } from "react";
import type { ServerProfile, User } from "../generated/protocol";
import type { ActivityStatus } from "./activity-status";
import { avatarImageCache } from "./message-image-cache";
import { useSession } from "./session";

const AVATAR_TONE_COUNT = 6;

function useAvatarSource(profile: ServerProfile | undefined, token: string | null, id: string | undefined) {
  const key = profile && token && id ? `${profile.origin}\0${profile.server_id}\0${token}\0${id}` : undefined;
  const [loaded, setLoaded] = useState<{ key: string; url: string }>();

  useEffect(() => {
    if (!key || !profile || !token || !id) return;
    let active = true;
    const handle = avatarImageCache.acquire(profile, token, id);
    void handle.promise.then((url) => {
      if (active && url) setLoaded({ key, url });
    });
    return () => {
      active = false;
      handle.release();
    };
  }, [id, key, profile, token]);

  if (!profile || !token || !id) return undefined;
  return loaded && loaded.key === key ? loaded.url : avatarImageCache.peek(profile, token, id);
}

export function ServerAvatar({ user, activity }: { user: User; activity?: ActivityStatus }) {
  const profile = useSession((state) => state.desktop?.profile);
  const token = useSession((state) => state.token);
  const source = useAvatarSource(profile, token, user.avatar_id);
  const index = Array.from(user.id).reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const tone = index % AVATAR_TONE_COUNT;
  return (
    <span className="server-avatar" aria-hidden="true" data-avatar-tone={tone}>
      {source
        ? <img src={source} alt="" />
        : Array.from(user.display_name)[0]?.toLocaleUpperCase("ru")}
      {activity && <span className="avatar-presence" data-activity={activity} />}
    </span>
  );
}
