import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode, type SubmitEvent } from "react";
import { SPEECH_DIRECTION_LIMIT, SPEECH_MAX_LINES, SPEECH_MAX_TAKES, SPEECH_TEXT_LIMIT } from "../pipeline/speech.ts";
import { ApiError, downloadVoiceBatch, fetchJobs, jobAction, submitSpeech, type Job } from "./api.ts";
import { ErrorText, StateBadge } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card } from "./components/ui/card.tsx";
import { Textarea } from "./components/ui/textarea.tsx";

interface VoiceProps {
  available: boolean;
  onUnauthorised: () => void;
}

type Draft = Parameters<typeof submitSpeech>[0];
const voiceJobsKey = ["voice-jobs"];

export function Voice(props: VoiceProps): ReactNode {
  return (
    <section data-screen="voice" aria-label="Voice dialogue" className="grid gap-5">
      <VoiceComposer {...props} />
      <VoiceBatches {...props} />
    </section>
  );
}

function VoiceComposer({ available, onUnauthorised }: VoiceProps): ReactNode {
  const [text, setText] = useState("");
  const [direction, setDirection] = useState("");
  const [takes, setTakes] = useState(2);
  const previous = useRef<{ text: string; batch: Draft } | null>(null);
  const client = useQueryClient();
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const tooLong = lines.findIndex((line) => line.length > SPEECH_TEXT_LIMIT);
  const canSubmit = available && lines.length > 0 && lines.length <= SPEECH_MAX_LINES && tooLong < 0 && direction.trim().length > 0;
  const submission = useMutation({
    mutationFn: submitSpeech,
    onSuccess: () => {
      previous.current = null;
      void client.invalidateQueries({ queryKey: voiceJobsKey });
    },
    onError: (error) => { if (error instanceof ApiError && error.status === 401) onUnauthorised(); },
  });

  const generate = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit || submission.isPending) return;
    const saved = previous.current;
    const batch = saved?.text === text && saved.batch.direction === direction && saved.batch.takes === takes
      ? saved.batch : { id: crypto.randomUUID(), lines, direction, takes };
    previous.current = { text, batch };
    submission.mutate(batch);
  };

  return (
    <Card className="p-4 sm:p-6">
      <form className="grid gap-4" onSubmit={generate}>
        <div className="grid gap-2">
          <label htmlFor="voice-text" className="font-semibold">What should it say?</label>
          <Textarea id="voice-text" required rows={5} value={text} aria-describedby="voice-text-help"
            onChange={(event) => { setText(event.target.value); }} />
          <p id="voice-text-help" className="text-sm text-muted-foreground">Paste one dialogue line per row. Blank rows are skipped.</p>
          {tooLong >= 0 && <ErrorText>{`Dialogue line ${String(tooLong + 1)} exceeds ${String(SPEECH_TEXT_LIMIT)} characters.`}</ErrorText>}
        </div>
        <div className="grid gap-2">
          <label htmlFor="voice-direction" className="font-semibold">What should it sound like?</label>
          <Textarea id="voice-direction" required maxLength={SPEECH_DIRECTION_LIMIT} rows={4} value={direction}
            placeholder="A low, steady voice. Speak quietly, pause for a breath, then say the last words with urgency."
            onChange={(event) => { setDirection(event.target.value); }} />
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-2 font-semibold">Takes per line
            <select className="min-h-11 rounded-md border border-input bg-card px-3" value={takes}
              onChange={(event) => { setTakes(Number(event.target.value)); }}>
              {Array.from({ length: SPEECH_MAX_TAKES }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
            </select>
          </label>
          <Button size="lg" type="submit" disabled={!canSubmit || submission.isPending}>
            {submission.isPending ? "Queueing…" : "Generate takes"}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">{`${String(lines.length)} of ${String(SPEECH_MAX_LINES)} lines · ${String(lines.length * takes)} takes`}</p>
        {!available && <p role="status" className="text-sm text-muted-foreground">Speech generation is currently unavailable.</p>}
        {submission.error && <ErrorText>{submission.error.message}</ErrorText>}
      </form>
    </Card>
  );
}

export function VoiceBatches({ available, onUnauthorised }: VoiceProps): ReactNode {
  const playing = useRef<HTMLAudioElement | null>(null);
  const client = useQueryClient();
  const notice = (error: Error): void => {
    if (error instanceof ApiError && error.status === 401) onUnauthorised();
  };
  const speech = useQuery({
    queryKey: voiceJobsKey,
    queryFn: async ({ signal }) => {
      try {
        return await fetchJobs(signal, "speech");
      } catch (error) {
        if (error instanceof Error) notice(error);
        throw error;
      }
    },
    refetchInterval: (query) => query.state.data?.some(active) ? 2000 : 15000,
  });
  const refresh = (): void => { void client.invalidateQueries({ queryKey: voiceJobsKey }); };
  const action = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: "cancel" | "retry" }) => jobAction(id, kind),
    onSuccess: refresh,
    onError: notice,
  });
  const batches = new Map<string, Job[]>();
  for (const job of speech.data ?? []) {
    const batch = batches.get(job.batchId);
    if (batch) batch.push(job);
    else batches.set(job.batchId, [job]);
  }
  return (
    <section id="voice-batches" aria-label="Voice batches" className="grid min-w-0 gap-4">
      <h2 className="text-lg font-semibold">Voice batches</h2>
      {speech.error && <ErrorText>{speech.error.message}</ErrorText>}
      {action.error && <ErrorText>{action.error.message}</ErrorText>}
      {speech.isPending && <p className="text-muted-foreground">Loading takes…</p>}
      {speech.isSuccess && batches.size === 0 && <p className="text-muted-foreground">No takes yet.</p>}
      {[...batches].map(([id, jobs]) => (
        <VoiceBatch key={id} id={id} jobs={jobs} onError={notice} busy={action.isPending} available={available}
          runAction={(job) => { action.mutate({ id: job.id, kind: active(job) ? "cancel" : "retry" }); }}
          play={(audio) => {
            if (playing.current !== audio) playing.current?.pause();
            playing.current = audio;
          }} />
      ))}
    </section>
  );
}

function VoiceBatch({ id, jobs, onError, busy, available, runAction, play }: {
  id: string;
  jobs: Job[];
  onError: (error: Error) => void;
  busy: boolean;
  available: boolean;
  runAction: (job: Job) => void;
  play: (audio: HTMLAudioElement) => void;
}): ReactNode {
  const [picked, setPicked] = useState<Record<number, string>>({});
  const expectedLines = jobs[0]?.speechLines ?? 1;
  const lines = Array.from({ length: expectedLines }, (_, index) => {
    const line = index + 1;
    return { line, takes: jobs.filter((job) => (job.speechLine ?? 1) === line) };
  });
  const selected = jobs.filter((job) => job.state === "done" && picked[job.speechLine ?? 1] === job.id);
  const download = useMutation({ mutationFn: downloadVoiceBatch, onError });

  return (
    <Card data-testid="voice-batch" className="grid min-w-0 gap-4 p-4 sm:p-6">
      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{jobs[0]?.direction}</p>
      {lines.map(({ line, takes }) => (
        <section key={line} aria-labelledby={`voice-${id}-line-${String(line)}`} className="grid min-w-0 gap-2">
          <h3 id={`voice-${id}-line-${String(line)}`} className="break-words font-semibold">
            {expectedLines > 1 && <span className="text-muted-foreground">{`Line ${String(line)} · `}</span>}
            {takes[0]?.prompt ?? "No takes remain for this line."}
          </h3>
          <ul className="grid gap-3">
            {takes.map((job) => {
              const audio = `/api/assets/${job.id}/audio.wav`;
              const title = `Take ${String(job.speechTake ?? job.position + 1)}`;
              return (
                <li key={job.id} className="grid min-w-0 gap-2 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2"><strong>{title}</strong><StateBadge job={job} /></div>
                  {job.state === "done" ? (
                    <>
                      <audio aria-label={title} className="w-full" controls preload="none" src={audio} onPlay={(event) => { play(event.currentTarget); }} />
                      <div className="flex flex-wrap items-center gap-x-3">
                        <label className="flex min-h-11 items-center gap-2 text-sm">
                          <input type="radio" name={`voice-${id}-pick-${String(line)}`} checked={picked[line] === job.id}
                            onChange={() => { setPicked((current) => ({ ...current, [line]: job.id })); }} />
                          {`Choose ${title}`}
                        </label>
                        <a className="inline-flex min-h-11 w-fit items-center rounded-md px-2 text-sm underline" download href={`${audio}?download=1`}>Download {title} WAV</a>
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      {job.error && <ErrorText>{job.error}</ErrorText>}
                      <Button type="button" disabled={busy || (!active(job) && !available)} onClick={() => { runAction(job); }}>
                        {active(job) ? "Cancel" : "Retry"}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" disabled={selected.length !== expectedLines || download.isPending}
          onClick={() => { download.mutate({ id, jobs: selected.map((job) => job.id) }); }}>
          {download.isPending ? "Preparing ZIP…" : "Download WAV ZIP"}
        </Button>
        <span className="text-sm text-muted-foreground" aria-live="polite">
          {`${String(selected.length)} of ${String(expectedLines)} lines selected`}
        </span>
      </div>
      {download.error && <ErrorText>{download.error.message}</ErrorText>}
    </Card>
  );
}

function active(job: Job): boolean {
  return job.state === "pending" || job.state === "submitted";
}
