import { redirect } from "next/navigation";
import { currentUser } from "@/server/session";
import { brandsForUser } from "@/ui/data";

export default async function Home() {
  const user = await currentUser();
  if (!user) redirect("/login");
  const brands = await brandsForUser(user);
  redirect(brands.length ? `/b/${brands[0].id}` : "/connections");
}
