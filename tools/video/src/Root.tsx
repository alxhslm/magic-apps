import { Composition } from 'remotion';
import { LaunchVideo } from './LaunchVideo';

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="Magimail"
        component={LaunchVideo}
        durationInFrames={840}
        fps={30}
        width={1920}
        height={1080}
      />
    </>
  );
};
