import type { AccountQuotaData, QuotaBucket } from './types.js';

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export function formatQuotaWindowLabel(bucket: QuotaBucket): string {
  const w = bucket.window.toLowerCase();
  if (w === '5h') return '5시간 한도';
  if (w === 'weekly') return '주간 한도';
  return bucket.name || bucket.id;
}

export function formatQuotaCountdown(
  resetTime: string | null,
  nowMs = Date.now(),
): string {
  if (!resetTime) return '리셋 시각 미정';
  const targetMs = Date.parse(resetTime);
  if (Number.isNaN(targetMs)) return resetTime;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '리셋 시간 경과 (새로고침 필요)';

  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}일`);
  if (hours > 0) parts.push(`${hours}시간`);
  if (days === 0 && minutes > 0) parts.push(`${minutes}분`);
  if (parts.length === 0) return '1분 미만';
  return `${parts.join(' ')} 후 리셋`;
}

export function formatQuotaResetLocal(resetTime: string | null): string {
  if (!resetTime) return '-';
  const d = new Date(resetTime);
  if (Number.isNaN(d.getTime())) return resetTime;
  return d.toLocaleString('ko-KR', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatQuotaCompactSummary(quota?: AccountQuotaData): string {
  if (!quota || !quota.available || quota.groups.length === 0) {
    return quota?.cliInstalled === false
      ? '남은 할당량 미연결 (agy CLI 미설치)'
      : '남은 할당량 조회 불가';
  }
  const groupTexts = quota.groups.map((g) => {
    const bucketText = g.buckets
      .map((b) => `${formatQuotaWindowLabel(b)} ${b.remainingPercent}%`)
      .join(' · ');
    return `${g.name}[${bucketText}]`;
  });
  return groupTexts.join(' | ');
}
