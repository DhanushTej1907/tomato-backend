import { Ending } from '../home/Ending';
import { Story } from '../home/Story';
import { UnderTheHood } from '../home/UnderTheHood';

export function Home() {
  return (
    <>
      <title>RiderFlow: Order From Anywhere</title>
      <Story />
      <UnderTheHood />
      <Ending />
    </>
  );
}
