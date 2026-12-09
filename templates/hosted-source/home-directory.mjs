// Bind this SQLite Durable Object to the app and project coordinators by
// namespace. Only the app forwards account and connector HTTP requests.
import {DurableObject} from 'cloudflare:workers';
import {createHomeDirectory} from 'turnkey/home-directory';

export const HomeDirectory = createHomeDirectory(DurableObject);
export default {fetch:() => new Response(null, {status:404})};
