import { type SearchOptions, searchProjectText } from "./project-search";

self.onmessage = (
  event: MessageEvent<{
    path: string;
    text: string;
    query: string;
    options: SearchOptions;
    limit: number;
  }>,
) => {
  self.postMessage(searchProjectText(event.data));
};
