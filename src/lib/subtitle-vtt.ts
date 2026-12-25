/** Retimestamp extracted cues for a stream whose video starts at a source offset. */
export function offsetSubtitleVtt(vtt: string, offsetSeconds: number): string {
  if (!Number.isFinite(offsetSeconds) || offsetSeconds <= 0) return vtt;
  const offset = Math.round(offsetSeconds * 1000);
  const timestamp = '(?:\\d+:)?\\d{2}:\\d{2}\\.\\d{3}';
  const timing = new RegExp(`^(${timestamp})[ \\t]+-->[ \\t]+(${timestamp})(.*)$`);
  const millis = (value: string) => value.split(':').reduce((total, part) => total * 60 + Number(part), 0) * 1000;
  const format = (value: number) => {
    const ms = Math.max(0, Math.round(value));
    return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  };
  return vtt.replace(/\r\n/g, '\n').split(/\n[ \t]*\n/).flatMap(block => {
    const lines = block.split('\n');
    if (/^(?:WEBVTT|STYLE|REGION|NOTE)(?:\s|$)/.test(lines[0])) return [block];
    const index = lines.findIndex(line => timing.test(line));
    if (index < 0) return [block];
    const match = lines[index].match(timing)!;
    const end = millis(match[2]) - offset;
    if (end <= 0) return [];
    lines[index] = `${format(millis(match[1]) - offset)} --> ${format(end)}${match[3]}`;
    return [lines.join('\n')];
  }).join('\n\n');
}
