'use client';

import { CircleAlert, Clock, Eye, EyeOff } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/feedback';
import { TextField } from '@/components/ui/fields';
import { errorMessage } from '@/lib/errors';
import { loginSchema, zodResolver, type LoginValues } from '@/lib/forms';
import { useSession } from '@/lib/session';

export default function LoginPage() {
  const { session, signIn } = useSession();
  const [visible, setVisible] = useState(false);
  const [failure, setFailure] = useState('');
  const { register, handleSubmit, formState } = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const submit = handleSubmit(async (values) => {
    setFailure('');
    try {
      await signIn(values);
    } catch (error) {
      setFailure(errorMessage(error));
    }
  });

  return (
    <>
      <h1 className="text-3xl font-semibold">Sign in</h1>
      <p className="mt-2 text-muted">Open your wallet or the operations console.</p>
      <form
        noValidate
        className="mt-8 space-y-5"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        {failure ? (
          <Notice tone="danger" icon={<CircleAlert aria-hidden="true" />}>
            {failure}
          </Notice>
        ) : session.status === 'signed-out' && session.expired ? (
          <Notice tone="brand" icon={<Clock aria-hidden="true" />}>
            Your session ended. Sign in to continue.
          </Notice>
        ) : null}
        <TextField
          label="Email"
          type="email"
          autoComplete="username"
          error={formState.errors.email?.message}
          {...register('email')}
        />
        <TextField
          label="Password"
          type={visible ? 'text' : 'password'}
          autoComplete="current-password"
          error={formState.errors.password?.message}
          suffix={
            <button
              type="button"
              aria-label={visible ? 'Hide password' : 'Show password'}
              onClick={() => {
                setVisible(!visible);
              }}
              className="grid size-9 place-items-center rounded-lg text-muted hover:text-ink"
            >
              {visible ? (
                <EyeOff className="size-[1.125rem]" aria-hidden="true" />
              ) : (
                <Eye className="size-[1.125rem]" aria-hidden="true" />
              )}
            </button>
          }
          {...register('password')}
        />
        <Button type="submit" className="w-full" busy={formState.isSubmitting}>
          Sign in
        </Button>
      </form>
      <p className="mt-6 text-sm text-muted">
        New to the simulation?{' '}
        <Link href="/register" className="font-medium text-brand hover:underline">
          Create an account
        </Link>
      </p>
    </>
  );
}
