import { useEffect, useState } from "react";
import { readAvatar } from "../api/client";
import type { ServerProfile, User } from "../generated/protocol";
import type { ActivityStatus } from "./activity-status";
import { useSession } from "./session";

const avatarColors = [
  ["#283b29", "#bad593"],
  ["#49372d", "#f0c6a9"],
  ["#2c3951", "#b4c7e9"],
  ["#3b304d", "#cdbce8"],
  ["#4c303a", "#ebbac6"],
  ["#29413a", "#b5d9cd"],
] as const;

type AvatarImage = {
  readers: number;
  controller: AbortController;
  source: Promise<string | undefined>;
};

const images = new Map<string, AvatarImage>();

function useAvatarSource(profile: ServerProfile | undefined, token: string | null, id: string | undefined) {
  const key = profile && token && id ? `${profile.origin}/${id}/${token}` : undefined;
  const [loaded, setLoaded] = useState<{ key: string; url: string }>();

  useEffect(() => {
    if (!key || !profile || !token || !id) return;
    let active = true;
    let image = images.get(key);
    if (!image) {
      const controller = new AbortController();
      const created: AvatarImage = { readers: 0, controller, source: Promise.resolve(undefined) };
      created.source = readAvatar(profile, token, id, controller.signal).then(
        (blob) => controller.signal.aborted ? undefined : URL.createObjectURL(blob),
        () => {
          if (images.get(key) === created) images.delete(key);
          return undefined;
        },
      );
      image = created;
      images.set(key, image);
    }
    const entry = image;
    entry.readers++;
    void entry.source.then((url) => {
      if (active && url) setLoaded({ key, url });
    });
    return () => {
      active = false;
      entry.readers--;
      if (entry.readers === 0) {
        images.delete(key);
        entry.controller.abort();
        void entry.source.then((url) => { if (url) URL.revokeObjectURL(url); });
      }
    };
  }, [id, key, profile, token]);

  return loaded && loaded.key === key ? loaded.url : undefined;
}

export function ServerAvatar({ user, activity }: { user: User; activity?: ActivityStatus }) {
  const profile = useSession((state) => state.desktop?.profile);
  const token = useSession((state) => state.token);
  const source = useAvatarSource(profile, token, user.avatar_id);
  const index = Array.from(user.id).reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const [backgroundColor, color] = avatarColors[index % avatarColors.length];
  return (
    <span className="server-avatar" aria-hidden="true" style={{ backgroundColor, color }}>
      {source
        ? <img src={source} alt="" />
        : Array.from(user.display_name)[0]?.toLocaleUpperCase("ru")}
      {activity && <span className="avatar-presence" data-activity={activity} />}
    </span>
  );
}
