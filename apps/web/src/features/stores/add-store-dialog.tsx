import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk } from "@/lib/queries.ts";

export function AddStoreDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const pathError = path && !path.startsWith("/") ? "Use an absolute path on the server." : null;

  const create = useAction(() => api.stores.create(name.trim(), path.trim()), {
    success: (r) => `Store “${r.store.name}” added`,
    failure: "Couldn't add store",
    invalidate: [qk.stores],
    onSuccess: () => {
      setName("");
      setPath("");
      onOpenChange(false);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !path.trim() || pathError) {
      return;
    }
    create.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Add a data store</DialogTitle>
            <DialogDescription>
              A directory on the server where models are kept. It’s created if missing and must be
              writable, and it can’t overlap another store.
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="store-name">
            <Input
              id="store-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="nvme-fast"
              maxLength={60}
              required
            />
          </Field>
          <Field
            label="Path"
            htmlFor="store-path"
            error={pathError}
            hint="Inside Docker, this is the path within the container (mount a volume there)."
          >
            <Input
              id="store-path"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/mnt/models"
              className="font-mono"
              required
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={create.isPending}
              disabled={!name.trim() || !path.trim()}
            >
              Add store
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
