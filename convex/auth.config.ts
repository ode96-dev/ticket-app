import { AuthConfig } from "convex/server";

export default {
    providers: [
        {
            domain: "https://certain-man-11.clerk.accounts.dev",
            applicationID: "convex",
        },
    ]
} satisfies AuthConfig;