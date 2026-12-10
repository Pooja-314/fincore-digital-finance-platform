import { type UserRole } from '@prisma/client';

export interface AuthContext {
  userId: string;
  email: string;
  role: UserRole;
  customerId: string | null;
}

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      auth?: AuthContext;
      rawBody?: Buffer;
    }
  }
}
