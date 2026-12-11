'use client';

import { useMutation } from '@tanstack/react-query';
import { Bot, FileText, Send, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Notice } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

export interface AssistantCitation {
  id: number;
  source: string;
  heading: string;
  excerpt: string;
}

export interface AssistantAnswer {
  answer: string;
  provider: string;
  citations: AssistantCitation[];
  tool_calls: { name: string; outcome: string }[];
}

interface Message {
  id: number;
  question: string;
  reply?: AssistantAnswer;
  error?: string;
}

const MAX_QUESTION = 1000;
const EXAMPLES = [
  'How are transfers kept idempotent?',
  'How does FinCore protect against double spending?',
  'What happens when a payment webhook is replayed?',
];

export function AssistantChat() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);

  const ask = useMutation({
    mutationFn: (text: string) =>
      apiRequest<{ data: AssistantAnswer }>('/api/v1/assistant/chat', {
        method: 'POST',
        body: JSON.stringify({ question: text }),
      }),
  });

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || ask.isPending) return;
    const id = nextId.current++;
    setMessages((current) => [...current, { id, question: trimmed }]);
    setQuestion('');
    ask.mutate(trimmed, {
      onSuccess: ({ data }) => {
        setMessages((current) => current.map((m) => (m.id === id ? { ...m, reply: data } : m)));
      },
      onError: (error) => {
        setMessages((current) =>
          current.map((m) => (m.id === id ? { ...m, error: errorMessage(error) } : m)),
        );
      },
    });
  };

  const onSubmit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    send(question);
  };

  return (
    <Card>
      <CardHeader
        title="FinCore AI Assistant"
        description="Answers come from FinCore documentation, with sources. Ask about a transfer by its ID to check its status."
      />
      <div className="space-y-4 px-5 pt-4 sm:px-6">
        <Notice tone="brand" icon={<ShieldCheck />}>
          Read-only. The assistant cannot move money or change anything, and it only shows transfers
          you are already allowed to see.
        </Notice>

        <div aria-live="polite" className="space-y-4">
          {messages.length === 0 ? (
            <div className="flex flex-wrap gap-2">
              {EXAMPLES.map((example) => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    send(example);
                  }}
                  className="rounded-full border border-line px-3 py-1.5 text-sm text-muted hover:border-brand hover:text-brand"
                >
                  {example}
                </button>
              ))}
            </div>
          ) : null}

          {messages.map((message) => (
            <div key={message.id} className="space-y-2">
              <p className="ml-auto w-fit max-w-[85%] rounded-2xl bg-brand px-4 py-2 text-sm text-white">
                {message.question}
              </p>
              {message.reply ? (
                <AssistantReply reply={message.reply} />
              ) : message.error ? (
                <Notice tone="danger">{message.error}</Notice>
              ) : (
                <p className="text-sm text-muted" role="status">
                  Thinking…
                </p>
              )}
            </div>
          ))}
          <div ref={endRef} />
        </div>
      </div>

      <form onSubmit={onSubmit} className="flex gap-2 p-5 sm:p-6">
        <label htmlFor="assistant-question" className="sr-only">
          Your question
        </label>
        <input
          id="assistant-question"
          value={question}
          maxLength={MAX_QUESTION}
          onChange={(event) => {
            setQuestion(event.target.value);
          }}
          placeholder="Ask about FinCore, or paste a transfer ID"
          autoComplete="off"
          className="h-11 min-w-0 flex-1 rounded-xl border border-line bg-white px-3.5 text-ink placeholder:text-faint focus:outline-2 focus:outline-brand/70"
        />
        <Button type="submit" busy={ask.isPending} disabled={!question.trim()}>
          <Send className="size-4" aria-hidden="true" />
          Ask
        </Button>
      </form>
    </Card>
  );
}

export function AssistantReply({ reply }: { reply: AssistantAnswer }) {
  return (
    <div className="max-w-[85%] rounded-2xl border border-line bg-canvas px-4 py-3 text-sm">
      <p className="flex gap-2">
        <Bot className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
        <span className="whitespace-pre-wrap">{reply.answer}</span>
      </p>
      {reply.citations.length > 0 ? (
        <div className="mt-3 border-t border-line pt-2">
          <p className="text-xs font-semibold text-muted">Sources</p>
          <ol className="mt-1 space-y-1">
            {reply.citations.map((citation) => (
              <li key={citation.id} className="flex gap-1.5 text-xs text-muted">
                <FileText className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  <span className="font-medium text-ink">[{citation.id}]</span> {citation.source} —{' '}
                  {citation.heading}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {reply.tool_calls.length > 0 ? (
        <p className="mt-2 text-xs text-muted">
          Read-only transfer lookup: {reply.tool_calls.map((call) => call.outcome).join(', ')}
        </p>
      ) : null}
    </div>
  );
}
