import type { ComponentType } from "react";
import type {
  ActivityAction, ActivityKind, ActivityState, ActivitySummary, CreateActivityConfig, MemberSummary,
} from "../../generated/protocol";
import type { SoundPlayer } from "../sound-effects";

export type ActivityStateSnapshot = {
  state: ActivityState;
  receivedAtMs: number;
};

export type ActivityComponentProps = {
  state: ActivityState;
  receivedAtMs: number;
  selfId: string;
  isAdmin: boolean;
  members?: ReadonlyMap<string, MemberSummary>;
  speakingUserIds: ReadonlySet<string>;
  deafened: boolean;
  busy: boolean;
  error?: string;
  sounds?: SoundPlayer;
  onAction: (action: ActivityAction, expectedRevision?: number) => Promise<boolean>;
  onJoinSeat: (slot?: string) => Promise<boolean>;
  onLeave: () => Promise<void>;
  onClose: () => Promise<void>;
  onClearError: () => void;
};

export type ActivityIconProps = {
  size?: number;
  className?: string;
};

export type ActivityDefinition = {
  kind: ActivityKind;
  name: string;
  shortDescription: string;
  minPlayers: number;
  maxPlayers: number;
  Icon: ComponentType<ActivityIconProps>;
  Component: ComponentType<ActivityComponentProps>;
  defaultConfig?: () => CreateActivityConfig;
  phaseLabel?: (summary: ActivitySummary) => string;
};

export type PendingActivityOpen = {
  channelId: string;
  activityId: string;
  sawChannel: boolean;
};
