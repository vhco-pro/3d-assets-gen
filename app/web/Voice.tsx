import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode, type SubmitEvent } from "react";
import { SPEECH_DIRECTION_LIMIT, SPEECH_MAX_TAKES, SPEECH_TEXT_LIMIT } from "../pipeline/speech.ts";
import { ApiError, fetchJobs, jobAction, submitSpeech, type Job } from "./api.ts";
import { ErrorText, StateBadge } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card } from "./components/ui/card.tsx";
import { Textarea } from "./components/ui/textarea.tsx";

type Draft = { id: string; text: string; direction: string; takes: number };

export function Voice({ available, onUnauthorised }: { available: boolean; onUnauthorised: () => void }): ReactNode {
  const [text, setText] = useState("");
  const [direction, setDirection] = useState("");
  const [takes, setTakes] = useState(2);
  const previous = useRef<Draft | null>(null);
  const playing = useRef<HTMLAudioElement | null>(null);
  const client = useQueryClient();
  const speech = useQuery({
    queryKey: ["voice-jobs"],
    queryFn: async ({ signal }) => {
      try {
        return await fetchJobs(signal, "speech");
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) onUnauthorised();
        throw error;
      }
    },
    refetchInterval: (query) => query.state.data?.some(active) ? 2000 : 15000,
  });
  const refresh = (): void => { void client.invalidateQueries({ queryKey: ["voice-jobs"] }); };
  const notice = (error: Error): void => {
    if (error instanceof ApiError && error.status === 401) onUnauthorised();
  };
  const submission = useMutation({
    mutationFn: submitSpeech,
    onSuccess: () => { previous.current = null; refresh(); },
    onError: notice,
  });
  const action = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: "cancel" | "retry" }) => jobAction(id, kind),
    onSuccess: refresh,
    onError: notice,
  });

  const generate = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!available || submission.isPending || !text.trim() || !direction.trim()) return;
    const saved = previous.current;
    const batch = saved?.text === text && saved.direction === direction && saved.takes === takes
      ? saved : { id: crypto.randomUUID(), text, direction, takes };
    previous.current = batch;
    submission.mutate(batch);
  };
  const batches = new Map<string, Job[]>();
  for (const job of speech.data ?? []) {
    const group = batches.get(job.batchId);
    if (group) group.push(job);
    else batches.set(job.batchId, [job]);
  }

  return (
    <section data-screen="voice" aria-label="Voice dialogue" className="grid gap-5">
      <Card className="p-4 sm:p-6">
        <form className="grid gap-4" onSubmit={generate}>
          <div className="grid gap-2">
            <label htmlFor="voice-text" className="font-semibold">What should it say?</label>
            <Textarea id="voice-text" required maxLength={SPEECH_TEXT_LIMIT} rows={3} value={text}
              onChange={(event) => { setText(event.target.value); }} />
          </div>
          <div className="grid gap-2">
            <label htmlFor="voice-direction" className="font-semibold">What should it sound like?</label>
            <Textarea id="voice-direction" required maxLength={SPEECH_DIRECTION_LIMIT} rows={4} value={direction}
              placeholder="A low, steady voice. Speak quietly, pause for a breath, then say the last words with urgency."
              onChange={(event) => { setDirection(event.target.value); }} />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="grid gap-2 font-semibold">Takes
              <select className="min-h-11 rounded-md border border-input bg-card px-3" value={takes}
                onChange={(event) => { setTakes(Number(event.target.value)); }}>
                {Array.from({ length: SPEECH_MAX_TAKES }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
              </select>
            </label>
            <Button size="lg" type="submit" disabled={!available || submission.isPending || !text.trim() || !direction.trim()}>
              {submission.isPending ? "Queueing…" : "Generate takes"}
            </Button>
          </div>
          {!available && <p role="status" className="text-sm text-muted-foreground">Speech generation is currently unavailable.</p>}
          {submission.error && <ErrorText>{submission.error.message}</ErrorText>}
        </form>
      </Card>
      <h2 className="text-lg font-semibold">Voice takes</h2>
      {speech.error && <ErrorText>{speech.error.message}</ErrorText>}
      {action.error && <ErrorText>{action.error.message}</ErrorText>}
      {speech.isPending && <p className="text-muted-foreground">Loading takes…</p>}
      {speech.isSuccess && batches.size === 0 && <p className="text-muted-foreground">No takes yet.</p>}
      {[...batches].map(([id, group]) => (
        <Card key={id} className="grid min-w-0 gap-4 p-4 sm:p-6">
          <div className="grid gap-1">
            <h3 className="break-words font-semibold">{group[0]?.prompt}</h3>
            <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{group[0]?.direction}</p>
          </div>
          <ul className="grid gap-3">
            {group.map((job) => {
              const audio = `/api/assets/${job.id}/audio.wav`;
              const title = `Take ${String(job.position + 1)}`;
              return (
                <li key={job.id} className="grid min-w-0 gap-2 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2"><strong>{title}</strong><StateBadge job={job} /></div>
                  {job.state === "done" ? (
                    <>
                      <audio aria-label={title} className="w-full" controls preload="none" src={audio} onPlay={(event) => {
                        if (playing.current !== event.currentTarget) playing.current?.pause();
                        playing.current = event.currentTarget;
                      }} />
                      <a className="w-fit rounded-md px-2 py-2 text-sm underline" download href={`${audio}?download=1`}>Download {title} WAV</a>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      {job.error && <ErrorText>{job.error}</ErrorText>}
                      <Button type="button" disabled={action.isPending || (!active(job) && !available)}
                        onClick={() => { action.mutate({ id: job.id, kind: active(job) ? "cancel" : "retry" }); }}>
                        {active(job) ? "Cancel" : "Retry"}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
    </section>
  );
}

function active(job: Job): boolean {
  return job.state === "pending" || job.state === "submitted";
}
