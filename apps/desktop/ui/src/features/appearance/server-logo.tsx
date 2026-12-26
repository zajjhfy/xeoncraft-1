import { isSafeBlobUrl, useAppearanceStore } from "./appearance-store";

export function ServerLogo({ size = 38, className }: { size?: number; className?: string }) {
  const logoMode = useAppearanceStore((state) => state.config.logoMode);
  const logoUrl = useAppearanceStore((state) => state.logoUrl);
  const showImage = logoMode === "image" && isSafeBlobUrl(logoUrl);

  return (
    <span
      className={className ? `server-logo ${className}` : "server-logo"}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {showImage ? (
        <img className="server-logo-img" src={logoUrl} alt="" />
      ) : (
        <svg className="server-logo-svg" viewBox="0 0 38 38" fill="none" aria-hidden="true">
          <rect width="38" height="38" rx="10" fill="var(--server-logo-bg, var(--server-accent))" />
          <path
            transform="translate(9.031 9.031)"
            d="M0 0L5.438 0L5.438 3.625L9.063 3.625L9.063 7.25L12.688 7.25L12.688 10.875L16.313 10.875L16.313 14.5L19.938 14.5L19.938 19.938L14.5 19.938L14.5 16.313L10.875 16.313L10.875 12.688L7.25 12.688L7.25 9.063L3.625 9.063L3.625 5.438L0 5.438L0 0Z"
            fill="var(--server-logo-fg, var(--server-ink))"
          />
          <path
            transform="translate(9.031 9.031)"
            d="M19.938 0L14.5 0L14.5 3.625L10.875 3.625L10.875 7.25L7.25 7.25L7.25 10.875L3.625 10.875L3.625 14.5L0 14.5L0 19.938L5.438 19.938L5.438 16.313L9.063 16.313L9.063 12.688L12.688 12.688L12.688 9.063L16.313 9.063L16.313 5.438L19.938 5.438L19.938 0Z"
            fill="var(--server-logo-fg, var(--server-ink))"
          />
        </svg>
      )}
    </span>
  );
}
