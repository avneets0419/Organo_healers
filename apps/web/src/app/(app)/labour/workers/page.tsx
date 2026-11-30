import type { Metadata } from "next";
import { Suspense } from "react";
import { WorkersView } from "@/components/labour/workers-view";

export const metadata: Metadata = { title: "Workers" };

export default function Page() {
  return (
    <Suspense>
      <WorkersView />
    </Suspense>
  );
}
