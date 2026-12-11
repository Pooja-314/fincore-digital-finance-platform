'use client';

import { CircleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/feedback';
import { TextField } from '@/components/ui/fields';
import { errorMessage } from '@/lib/errors';
import { registerSchema, zodResolver, type RegisterValues } from '@/lib/forms';
import { useSession } from '@/lib/session';

export default function RegisterPage() {
  const { register: createAccount } = useSession();
  const [failure, setFailure] = useState('');
  const { register, handleSubmit, formState } = useForm<RegisterValues>({
    resolver: zodResolver(registerSchema),
    defaultValues: { fullName: '', email: '', password: '' },
  });
  const { errors } = formState;
  const submit = handleSubmit(async (values) => {
    setFailure('');
    try {
      await createAccount(values);
    } catch (error) {
      setFailure(errorMessage(error));
    }
  });

  return (
    <>
      <h1 className="text-3xl font-semibold">Create an account</h1>
      <p className="mt-2 text-muted">
        Use made-up details. A wallet is added separately, so a new account starts empty.
      </p>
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
        ) : null}
        <TextField
          label="Full name"
          autoComplete="name"
          error={errors.fullName?.message}
          {...register('fullName')}
        />
        <TextField
          label="Email"
          type="email"
          autoComplete="username"
          error={errors.email?.message}
          {...register('email')}
        />
        <TextField
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="At least 12 characters, with upper and lower case, a number and a symbol."
          error={errors.password?.message}
          {...register('password')}
        />
        <Button type="submit" className="w-full" busy={formState.isSubmitting}>
          Create account
        </Button>
      </form>
      <p className="mt-6 text-sm text-muted">
        Already registered?{' '}
        <Link href="/login" className="font-medium text-brand hover:underline">
          Sign in
        </Link>
      </p>
    </>
  );
}
