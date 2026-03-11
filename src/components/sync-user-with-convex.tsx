"use client";

import { useUser } from "@clerk/nextjs";
import { useMutation } from "convex/react";
import { useEffect } from "react";
import { api } from "../../convex/_generated/api";

const SyncUserWithConvex = () => {
  const { user } = useUser();

  const updateUser = useMutation(api.users.updateUser);

  useEffect(() => {
    if (!user) return;

    const syncUser = async () => {
      try {
        await updateUser({
          userId: user.id,
          email: user.emailAddresses[0].emailAddress,
          name: `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim(),
        });
      } catch (error) {
        console.log("error", error);
      }
    };

    syncUser();
  }, [user, updateUser]);
  return <div></div>;

  return null;
};

export default SyncUserWithConvex;
