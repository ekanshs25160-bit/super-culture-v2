import { useContext } from 'react';
import { AudioContext, AudioProgressContext } from '../context/AudioContext';

export const useAudio = () => {
  return useContext(AudioContext);
};

export const useAudioProgress = () => {
  return useContext(AudioProgressContext);
};

export default useAudio;

