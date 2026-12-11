import { AssistantChat } from '@/components/assistant';
import { PageHeader } from '@/components/ui/card';

export default function AssistantPage() {
  return (
    <>
      <PageHeader
        title="Assistant"
        description="Ask questions about how FinCore works, or check a transfer's status."
      />
      <AssistantChat />
    </>
  );
}
