/** An error whose message is written for the person using the dashboard and is safe to show. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}
