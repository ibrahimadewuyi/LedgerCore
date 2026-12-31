export type Audience = 'PUBLIC' | 'CUSTOMER' | 'ADMIN';

const AUDIENCES = 'access:audiences';

/** Adds to the marks already there, so that two marks on one route are noticed. */
const mark = (audience: Audience): MethodDecorator => (_target, _name, descriptor) => {
  const handler = descriptor.value as object;
  Reflect.defineMetadata(AUDIENCES, [...audiencesOf(handler), audience], handler);
};

// Every route needs exactly one. They do not compile on a class: a route added later must get its own.
/** Works without a token. */
export const Public = () => mark('PUBLIC');
export const CustomerOnly = () => mark('CUSTOMER');
/** The role and status are checked in the database. A write also calls RoleCheck.requireActiveAdmin. */
export const AdminOnly = () => mark('ADMIN');

export const audiencesOf = (handler: object): Audience[] =>
  (Reflect.getMetadata(AUDIENCES, handler) as Audience[] | undefined) ?? [];

/** Undefined for a route without exactly one mark, which nobody may call. */
export function audienceOf(handler: object): Audience | undefined {
  const audiences = audiencesOf(handler);
  return audiences.length === 1 ? audiences[0] : undefined;
}
