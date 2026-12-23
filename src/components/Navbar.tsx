"use client";
import React, { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from 'next/link';

type User = { email?: string };

const Navbar: React.FC = () => {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const router = useRouter();
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const getUser = async () => {
      try {
        const { createClient } = await import('@/lib/auth/supabaseClient.client');
        const supabase = createClient();
        
        const { data } = await supabase.auth.getUser();
        setUser(data.user);
      } catch (error) {
        console.error('Error getting user:', error);
      }
    };
    
    getUser();
  }, []);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    if (dropdownOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    } else {
      document.removeEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [dropdownOpen]);

  const handleLogout = async () => {
    await fetch("/api/logout", { method: "POST" });
    router.push("/");
  };

  return (
    <nav className="w-full bg-[#15192a] border-b border-white/10 px-4 md:px-6 py-3 flex items-center justify-between relative z-50">
      <div className="relative" ref={dropdownRef}>
        <button
          type="button"
          aria-label="Account"
          aria-expanded={dropdownOpen}
          className="flex items-center justify-center w-10 h-10 rounded-full bg-[#334269]/60 hover:bg-[#334269]/80 text-white focus:outline-none focus:ring-2 focus:ring-[#f3aacb]"
          onClick={() => setDropdownOpen((open) => !open)}
        >
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.5 20.25a8.25 8.25 0 1115 0v.25a.75.75 0 01-.75.75H5.25a.75.75 0 01-.75-.75v-.25z" />
          </svg>
        </button>
        {dropdownOpen && (
          <div className="absolute left-0 mt-2 w-48 bg-white border border-gray-200 rounded-lg shadow-lg py-2 z-50">
            <div className="px-4 py-2 text-gray-700 text-sm border-b">{user?.email || "Account"}</div>
            <button
              className="w-full text-left px-4 py-2 text-red-600 hover:bg-gray-100 text-sm"
              onClick={handleLogout}
            >
              Logout
            </button>
          </div>
        )}
      </div>
      <Link href="/" className="bg-white/80 backdrop-blur-md shadow-lg rounded-xl px-4 py-2">
        <span className="text-lg md:text-2xl font-extrabold text-[#334269] tracking-tight drop-shadow-sm">rudolpho-chat</span>
      </Link>
    </nav>
  );
};

export default Navbar; 