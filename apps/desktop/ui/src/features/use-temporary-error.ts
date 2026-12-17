import { useCallback, useEffect, useState } from "react";

const ERROR_DURATION_MS = 8_000;

export function useTemporaryError() {
  const [notice, setNotice] = useState<{ message: string } | null>(null);
  const setError = useCallback((message: string) => {
    setNotice(message ? { message } : null);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice((current) => current === notice ? null : current);
    }, ERROR_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return [notice?.message ?? "", setError] as const;
}
