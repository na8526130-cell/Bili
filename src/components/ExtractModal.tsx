import { useState } from 'react';
import { Check, Copy, Link2, Loader2, Play, X } from 'lucide-react';
import type { YtDlpInfoResponse } from '../types';
import { extractBiliIdFromInput, formatBytes, formatSeconds, shortCodec } from '../utils';

interface ExtractModalProps {
  open: boolean;
  onClose: () => void;
  onPlayVideo: (bvid: string, formatId?: string) => void;
}

export function ExtractModal({ open, onClose, onPlayVideo }: ExtractModalProps) {
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<YtDlpInfoResponse | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  if (!open) return null;

  const handleInspect = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = extractBiliIdFromInput(input);
    if (!id) {
      setError('有効なBV番号（例: BV1XDUJzSEvg）、av番号、またはbilibili動画URLを入力してください。');
      return;
    }
    setLoading(true);
    setError(null);
    setInfo(null);
    try {
      const res = await fetch(`/api/ytdlp/formats?id=${encodeURIComponent(id)}`);
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.error || 'yt-dlpでの抽出に失敗しました。');
      }
      setInfo(json as YtDlpInfoResponse);
    } catch (err: any) {
      setError(err?.message || '抽出に失敗しました。');
    } finally {
      setLoading(false);
    }
  };

  const copyCommand = async () => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.ytdlpCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hls-extract-title"
        className="w-full max-w-2xl overflow-hidden rounded-2xl border border-[#E3E5E7] bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#E3E5E7] px-5 py-4">
          <div className="flex items-center gap-2">
            <Link2 className="h-5 w-5 text-[#FB7299]" />
            <h2 id="hls-extract-title" className="text-[16px] font-semibold text-[#18191C]">
              yt-dlp HLSストリーム抽出
            </h2>
          </div>
          <button
            type="button"
            aria-label="閉じる"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#61666D] hover:bg-[#F1F2F3] hover:text-[#18191C]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="max-h-[80vh] overflow-y-auto p-5">
          <p className="text-[13px] text-[#61666D]">
            公開中のbilibili動画のURL・BV番号・av番号を貼り付けると、yt-dlpで利用可能な画質一覧を解析し、HLS (.m3u8) へ変換して再生できます。
          </p>

          <form onSubmit={handleInspect} className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="例: https://www.bilibili.com/video/BV1XDUJzSEvg"
              className="h-10 flex-1 rounded-lg border border-[#E3E5E7] bg-[#F6F7F8] px-3.5 text-[14px] text-[#18191C] placeholder:text-[#9499A0] focus:border-[#00AEEC] focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#FB7299] px-5 text-[14px] font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#FC8BAB] disabled:opacity-60"
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              フォーマット解析
            </button>
          </form>

          {error && (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
              {error}
            </div>
          )}

          {info && (
            <div className="mt-5 space-y-4">
              <div className="flex flex-col gap-3 rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold text-[#18191C]">
                    {info.title}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[#61666D] tabular-nums">
                    <span className="font-mono">{info.bvid}</span>
                    <span aria-hidden="true">·</span>
                    <span>{info.uploader || '不明'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatSeconds(info.duration)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onPlayVideo(info.bvid);
                    onClose();
                  }}
                  className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#00AEEC] px-4 text-[13px] font-semibold text-white hover:bg-[#40C5F1]"
                >
                  <Play className="h-3.5 w-3.5 fill-white" />
                  HLSで再生
                </button>
              </div>

              <div>
                <h3 className="mb-2 text-[13px] font-semibold text-[#18191C]">
                  抽出された画質（クリックしてHLS生成）
                </h3>
                <div className="overflow-x-auto rounded-lg border border-[#E3E5E7]">
                  <table className="w-full text-left text-[12px] tabular-nums">
                    <thead className="bg-[#F6F7F8] text-[#61666D]">
                      <tr>
                        <th className="px-3 py-2 font-medium">ID</th>
                        <th className="px-3 py-2 font-medium">解像度</th>
                        <th className="px-3 py-2 font-medium">コーデック</th>
                        <th className="px-3 py-2 font-medium text-right">ビットレート</th>
                        <th className="px-3 py-2 font-medium text-right">サイズ目安</th>
                        <th className="px-3 py-2 font-medium text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E3E5E7]">
                      {info.videoQualities.map((f) => (
                        <tr key={f.formatId} className="hover:bg-[#F6F7F8]">
                          <td className="px-3 py-2 font-mono text-[#61666D]">{f.formatId}</td>
                          <td className="px-3 py-2 font-medium text-[#18191C]">
                            {f.height ? `${f.height}p` : f.formatNote}
                            {f.fps && f.fps >= 50 ? ` ${Math.round(f.fps)}fps` : ''}
                          </td>
                          <td className="px-3 py-2 text-[#61666D]">{shortCodec(f.vcodec)}</td>
                          <td className="px-3 py-2 text-right font-mono text-[#61666D]">
                            {f.vbr || f.tbr ? `${Math.round(f.vbr || f.tbr || 0)} kbps` : '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-[#61666D]">
                            {formatBytes(f.filesize)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                onPlayVideo(info.bvid, f.formatId);
                                onClose();
                              }}
                              className="rounded-md bg-[#00AEEC]/10 px-2.5 py-1 font-medium text-[#00AEEC] hover:bg-[#00AEEC] hover:text-white transition-colors"
                            >
                              再生
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[12px] font-medium text-[#61666D]">yt-dlp CLIコマンド</span>
                  <button
                    type="button"
                    onClick={copyCommand}
                    className="inline-flex items-center gap-1 text-[12px] font-medium text-[#00AEEC] hover:underline"
                  >
                    {copiedCmd ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedCmd ? 'コピーしました' : 'コピー'}
                  </button>
                </div>
                <code className="block overflow-x-auto rounded-lg bg-[#18191C] px-3 py-2.5 font-mono text-[12px] text-white/90">
                  {info.ytdlpCommand}
                </code>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
